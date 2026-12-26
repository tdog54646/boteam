import { BaseWindow, ImageView, nativeImage } from 'electron'
import type { PluginNavigationHint } from '../../shared/contracts/plugins.mts'

// A child WebContentsView covers even the topmost DOM layer on macOS. A
// non-activating child of this window can cross that boundary without giving
// the guest our navigation labels or starting another renderer.
export function panelNavigationHint(owner:Electron.BrowserWindow) {
  let current:BaseWindow|undefined
  function reveal() {
    if(current && !current.isDestroyed())current.showInactive()
  }
  function hide() {
    if(!current)return
    const child=current
    current=undefined
    owner.off('focus',reveal)
    owner.off('blur',hide)
    owner.off('resize',hide)
    owner.off('hide',hide)
    owner.off('minimize',hide)
    if(!child.isDestroyed())child.destroy()
  }
  function show(hint:PluginNavigationHint) {
    hide()
    if(owner.isDestroyed() || !owner.isVisible() || owner.isMinimized())return false
    const frame=owner.getContentBounds()
    const zoom=owner.webContents.getZoomFactor()
    const x=Math.round(hint.x*zoom),y=Math.round(hint.y*zoom)
    const width=Math.round(hint.width*zoom),height=Math.round(hint.height*zoom)
    if(x+width>frame.width || y+height>frame.height)return false
    const image=new ImageView()
    image.setImage(nativeImage.createFromBitmap(Buffer.from(hint.pixels),{
      width:hint.width*2,height:hint.height*2,scaleFactor:2/zoom,
    }))
    current=new BaseWindow({
      parent:owner,x:frame.x+x,y:frame.y+y,width,height,show:false,
      focusable:false,frame:false,transparent:true,hasShadow:false,skipTaskbar:true,
      resizable:false,fullscreenable:false,minimizable:false,
    })
    try {
      current.setIgnoreMouseEvents(true)
      current.setContentView(image)
      // A background window can receive hover events. Keep its hint hidden
      // until activation instead of falling back to the clipped DOM label.
      if(owner.isFocused())reveal()
      else owner.once('focus',reveal)
      owner.once('blur',hide)
      owner.once('resize',hide)
      owner.once('hide',hide)
      owner.once('minimize',hide)
      return true
    } catch(error) {
      hide()
      throw error
    }
  }
  return {show,hide}
}
