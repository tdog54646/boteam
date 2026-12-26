import { z } from 'zod'
import { launchFields } from './runtime.mts'
import type { WindowContext, WindowHandlers } from '../workspace-types.mts'
import type { AccountOperations } from '../workspace-resources.mts'
import type { PluginCapability } from '../../shared/contracts/plugins.mts'
import { replacePrivateFile } from '../private-files.mts'
import { type PluginHost, exportRequest, pickRequest } from './host.mts'
import { readPluginFile,readRegularFile } from './manifest.mts'
import { maxIndex,registryId,registryPackage,registrySource } from './signed-index.mts'
import { pluginUrl } from './network.mts'

type Host = AccountOperations & {plugins:PluginHost; closed:boolean}
type Dialogs = Pick<Electron.Dialog,'showMessageBox'|'showOpenDialog'|'showSaveDialog'>
const pixel=z.number().finite().min(0).max(32000)
const bounds=z.strictObject({x:pixel,y:pixel,width:pixel,height:pixel})
const navigationHint=z.strictObject({
  x:pixel.int().max(128),y:pixel.int(),width:pixel.int().positive().max(512),height:pixel.int().positive().max(80),
  pixels:z.instanceof(Uint8Array),
}).refine(hint=>hint.pixels.byteLength===hint.width*hint.height*2*2*4)
const panel=z.strictObject({...launchFields,fileRef:z.uuid().optional(),key:z.uuid(),language:z.enum(['zh','en']),dark:z.boolean(),scale:z.number().min(0.5).max(3),bounds})
const language=z.enum(['zh','en']).optional()
const registryChange={language,source:registryId,sequence:z.number().int().positive()}
const registryCommand=z.discriminatedUnion('operation',[
  z.strictObject({operation:z.literal('list'),language}),
  z.strictObject({operation:z.literal('subscribe'),language,key:z.string().max(96),location:z.string().max(1024).nullable()}),
  z.strictObject({...registryChange,operation:z.literal('refresh')}),
  z.strictObject({...registryChange,operation:z.literal('remove')}),
])
type Commands = 'pluginRegistry'|'pluginReport'|'pluginServiceAccess'|'pluginEditorAction'|'pluginEditorAppearance'|'pluginOpenPanel'|'pluginResizePanel'|'pluginNavigationHint'|'pluginClosePanel'|'pluginPick'|'pluginInstall'|'pluginReview'|'pluginRemove'|'pluginExport'

// Keep file paths and the final permission decision in the owning window.
export function pluginWindowCommands(ws:Host,dialog:Dialogs,restoring:()=>boolean) {
  const filters=[{name:'BoTeam Plugin',extensions:['json']}]
  function run<T>(page:WindowContext, action:(live:()=>void)=>Promise<T>) {
    const document=page.documentRevision
    function live() {
      if (ws.closed || restoring() || page.window.isDestroyed() || document!==page.documentRevision)
        throw new Error('工作台或插件页面已关闭，请重新操作。')
    }
    live()
    return ws.accountOperation(action(live))
  }
  return {
    pluginRegistry(page,input) {
      return run(page,async live=>{
        const p=registryCommand.parse(input)
        const manager=ws.plugins.registries
        const t=(zh:string,en:string)=>p.language==='en'?en:zh
        if(p.operation==='list')return manager.list()
        const prior=p.operation==='subscribe'?null:manager.current(p.source,p.sequence)
        const key=p.operation==='subscribe'?p.key:prior!.publicKey
        const location=p.operation==='subscribe'?p.location:prior!.location
        const href=location===null?null:pluginUrl(location)
        const source=registrySource(key)
        if(prior && prior.source!==source)throw new Error('发布公钥不匹配。')
        const removing=p.operation==='remove'
        const ok=await dialog.showMessageBox(page.window,{
          type:'warning',cancelId:0,defaultId:0,buttons:[t('取消','Cancel'),removing?t('移除','Remove'):t('检查签名','Verify signature')],
          message:removing?t('移除此订阅源并停用它的插件？','Remove this source and disable its plugins?'):
            href?t('从此地址读取签名索引？','Fetch the signed catalog?'):t('使用此公钥检查本地索引？','Verify a local catalog with this key?'),
          detail:[href??t('离线文件','Offline file'),'SHA-256  '+source.slice(9),removing?
            t('移除关联授权。保留已安装的文件和撤销记录。','Grants will be removed. Installed files and revocation history are kept.'):
            t('请通过独立渠道核对公钥指纹。签名不能保证代码安全。不会自动安装新版本，已撤销的版本将立即停用。',
              'Check this fingerprint independently. A signature cannot guarantee safe code. No automatic installs. Revoked versions will be disabled.')].join('\n'),
        })
        live()
        if(ok.response!==1)return manager.list()
        if(removing)manager.remove(p.source,p.sequence)
        else{
          let bytes:Uint8Array
          if(href)bytes=await manager.fetch(href)
          else{
            const selected=await dialog.showOpenDialog(page.window,{
              title:t('选择签名索引','Select a signed catalog'),properties:['openFile','noResolveAliases'],
              filters:[{name:'BoTeam Registry',extensions:['boteam-registry']}],
            })
            live()
            if(selected.canceled || !selected.filePaths[0])return manager.list()
            bytes=readRegularFile(selected.filePaths[0],maxIndex)
          }
          live()
          manager.apply({key,bytes,location:href,expected:prior?.sequence})
        }
        return manager.list()
      })
    },
    pluginReport(page,input) {
      return run(page,async live=>{
        const p=registryPackage.extend({language}).parse(input)
        const entry=ws.plugins.registries.entries().find(e=>e.source===p.source && e.id===p.id)
        const installed=ws.plugins.store.db.get('SELECT id FROM plugin_installs WHERE pluginId=? AND source=?',p.id,p.source)
        const local=installed && ws.plugins.store.info(ws.plugins.store.row(String(installed.id)))
        if(!entry && !local)throw new Error('无法找到这个版本。')
        const report={source:p.source,plugin:p.id,version:local?.version??entry?.version,digest:local?.digest??entry?.release?.digest,
          issue:'',steps:[]}
        const result=await dialog.showSaveDialog(page.window,{
          title:p.language==='en'?'Export issue report':'导出问题报告',defaultPath:p.id+'-report.json',filters,
        })
        live()
        if(result.canceled || !result.filePath)return false
        replacePrivateFile(result.filePath,Buffer.from(JSON.stringify(report,null,2)+'\n'),{verify:live})
        return true
      })
    },
    pluginServiceAccess(page,p) {
      return run(page,async live=>ws.plugins.remote.configure(p,async data=>{
        const t=(zh:string,en:string)=>p.language==='en'?en:zh
        const remove=data.disconnect,inspect=data.description===undefined
        const result=await dialog.showMessageBox(page.window,{
          type:'warning',defaultId:0,cancelId:0,buttons:[t('取消','Cancel'),remove?t('断开','Disconnect'):
            inspect?t('连接并检查','Connect and inspect'):t('批准此工具','Approve this tool')],
          message:remove?t('删除此专属服务及其本机凭据？','Remove this dedicated connection and its local credential?'):
            inspect?t('允许连接到以下 HTTPS 服务？','Allow this HTTPS connection?'):t('允许此 Bot 使用检索工具？','Allow search for this Bot?'),
          detail:[data.destination,data.bot+' · '+data.name,
            ...(remove?[]:inspect?[data.authenticated?t('将发送输入的令牌来检查工具。','Your token will be sent for discovery.'):
              t('仅检查工具列表。','Only the tool catalog will be inspected.')]:
              [t('仅允许 query 字符串。每次查询仍需确认。下方为服务自述。','Only a query string. Each search requires approval. The service describes itself below.'),
                data.description||'—'])].join('\n'),
        })
        live()
        return result.response===1
      },live))
    },
    pluginEditorAction(page,p) {
      const input=z.strictObject({key:z.uuid(),action:z.enum(['open','new','save','saveAs','reload','autoSave','close'])}).parse(p)
      return run(page,async live=>{
        const result=await ws.plugins.runtime.panels?.editorAction?.(page,input.key,input.action)
        live()
        return result===true
      })
    },
    pluginEditorAppearance(page,p) {
      const req=z.strictObject({key:z.uuid(),dark:z.boolean(),scale:z.number().min(0.5).max(3)}).parse(p)
      ws.plugins.runtime.panels?.appearance?.(page,req.key,req.dark,req.scale)
    },
    pluginOpenPanel(page,p) {
      return run(page,async live=>{
        await ws.plugins.runtime.open(page,panel.parse(p))
        live()
      })
    },
    pluginResizePanel(page,p) {
      const req=z.strictObject({key:z.uuid(),bounds}).parse(p)
      ws.plugins.runtime.panels?.layout(page,req.key,req.bounds)
    },
    pluginNavigationHint(page,p) {
      const {key,hint}=z.strictObject({key:z.uuid(),hint:navigationHint.nullable()}).parse(p)
      return ws.plugins.runtime.panels?.navigationHint?.(page,key,hint)??false
    },
    pluginClosePanel(page,p) {
      ws.plugins.runtime.panels?.close(page,z.strictObject({key:z.uuid()}).parse(p).key)
    },
    pluginPick(page,p) {
      return run(page,async live=>{
        const input=pickRequest.parse(p)
        if (input.builtin || input.registry) {
          const preview=await ws.plugins.pick(page,input)
          live()
          return preview
        }
        const result=await dialog.showOpenDialog(page.window,{
          title:input.language==='en'?'Choose a BoTeam plugin':'选择 BoTeam 插件清单',properties:['openFile'],filters,
        })
        live()
        const file=result.filePaths[0]
        if (!file || result.canceled) return null
        return ws.plugins.pick(page,input,readPluginFile(file))
      })
    },
    pluginInstall(page,p) {
      return run(page,async ()=>ws.plugins.install(page,p))
    },
    pluginReview(page,p) {
      return run(page,async live=>{
        const plan=ws.plugins.prepareReview(p)
        const {grant,subject}=plan
        const t=(zh:string,en:string)=>plan.language==='en'?en:zh
        const editor=plan.manifest.runtime && 'editor' in plan.manifest.runtime.panel
        const labels:Record<PluginCapability,string>={
          'draft.insert':t('确认后插入草稿','Insert reviewed drafts'),
          'items.readCounts':t('查看本会话的事项数量','Read item counts for this chat'),
          'service.check':t('检查关联工具的本机配置','Check linked tool configuration'),
          'panel.open':t('在独立沙箱中显示交互界面','Display an isolated interactive panel'),
          'storage.local':t('保存此插件的数据','Save this plugin’s data'),
          'file.open':editor?t('读取你选择的文件','Read files you select'):t('读取你通过对话框或文件菜单选择的副本','Read copies of files you explicitly choose'),
          'file.save':editor?
            t('按你的操作保存到原文件或另存副本','Save to the original file or a copy on request'):t('保存到你选择的位置','Save files to a location you choose'),
          'worker.run':t('执行具有本机权限的代码','Run code with local user privileges'),
          'events.task':t('接收此会话的任务完成状态','Receive task outcomes in this chat'),
          'tool.use':t('按需为单次任务提供工具','Offer a tool for a single task'),
        }
        const source=plan.source==='builtin'?t('系统默认','System default'):plan.source==='local'?
          t('本地文件，发布者未验证','Local file, unverified author'):t('订阅源签名指纹 ','Signing key fingerprint ')+plan.source.slice(9)
        const scope=subject && (subject.kind==='draft'?t('新建私聊草稿','New direct drafts'):
          subject.kind==='group'?t('群聊','Group'):t('主人私聊','Private chat'))
        if (plan.manifest.runtime?.worker) {
          const trust=await dialog.showMessageBox(page.window,{
            type:'warning',defaultId:0,cancelId:0,buttons:[t('取消','Cancel'),t('信任此版本的代码','Trust code for this version')],
            message:t('允许插件执行本机代码？','Allow native code execution?'),
            detail:[source,plan.title+' · '+plan.manifest.id+' · '+plan.manifest.version,
              t('独立进程拥有你当前用户的权限，可以访问本机文件、网络和凭据。只信任你了解的代码。停用不会撤回已发生的操作。',
                'The process runs as you. It can access local files, credentials and the network. Only trust code you understand. Disabling cannot reverse past actions.'),
              'SHA-256 '+p.digest].join('\n'),
          })
          live()
          if (trust.response!==1) return null
        }
        const result=await dialog.showMessageBox(page.window,{
          type:'question',defaultId:0,cancelId:0,buttons:[t('取消','Cancel'),t('确认并启用','Confirm and enable')],
          message:t('启用插件','Enable plugin')+' “'+plan.title+'” '+plan.manifest.version+'?',
          detail:[source+' · '+plan.manifest.id,
            subject && [subject.name,scope,subject.title].filter(Boolean).join(' · '),
            plan.capabilities.length ? plan.capabilities.map(k=>labels[k]).join('\n') : t('仅展示静态文本。','Static text only.'),
            ...(grant?.bindings.map(b=>b.name)??[]),
            plan.action!=='enable' && t('切换版本会撤销旧版本的全部授权。','Switching versions revokes all previous grants.'),
          ].filter(Boolean).join('\n'),
        })
        live()
        return result.response===1 ? plan.commit() : null
      })
    },
    pluginRemove(page,p) {
      return run(page,async live=>{
        const plan=ws.plugins.prepareRemoval(p)
        const t=(zh:string,en:string)=>plan.language==='en'?en:zh
        const result=await dialog.showMessageBox(page.window,{
          type:'warning',defaultId:0,cancelId:0,buttons:[t('取消','Cancel'),t('卸载','Uninstall')],
          message:t('卸载插件','Uninstall plugin')+' “'+plan.pluginId+'” ?',
          detail:t('删除此插件的版本、授权、关联和设置。保留聊天、已插入的草稿和 Bot 工具。',
            'Remove all versions, grants, links and preferences. Chats, inserted drafts and Bot tools are kept.'),
        })
        live()
        return result.response===1 ? plan.commit() : null
      })
    },
    pluginExport(page,p) {
      return run(page,async live=>{
        const input=exportRequest.parse(p)
        const {name,bytes}=await ws.plugins.exportFile(input,page)
        live()
        const result=await dialog.showSaveDialog(page.window,{
          title:input.language==='en'?'Save plugin manifest':'保存插件清单',defaultPath:name,filters,
        })
        live()
        if (result.canceled || !result.filePath) return false
        replacePrivateFile(result.filePath,bytes,{verify:live})
        return true
      })
    },
  } satisfies WindowHandlers<Commands>
}
