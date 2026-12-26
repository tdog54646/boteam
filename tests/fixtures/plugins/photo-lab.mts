import { app } from './kit.mts'

export const photoLab=app({
  id:'photo-lab',name:['图片工坊','Image workshop'],category:'productivity',features:['file.open','file.save'],
  openWith:['png','jpg','jpeg','webp'],
  description:['裁剪、旋转或调整照片尺寸和色彩，本地导出 PNG。','Crop, rotate, resize and tone an image, then save a local PNG.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Open image">打开图片</button>
<span id="file" class="dim" data-en="PNG, JPEG or WebP · up to 2 MB">PNG、JPEG 或 WebP · 最大 2 MB</span>
<div class="spacer"></div><button id="reset" data-en="Reset">还原</button><button id="save" class="primary" disabled data-en="Export PNG">导出 PNG</button></div>
<main><section><canvas id="image" hidden></canvas><button id="pick" data-en="Choose a photo to begin">选择图片开始编辑</button></section>
<aside><h3 data-en="Geometry">构图</h3><div><button id="rotate" data-en="Rotate 90°">旋转 90°</button> <button id="mirror" data-en="Flip">镜像</button></div>
<label><span data-en="Crop">裁剪比例</span><select id="aspect"><option value="0" data-en="Original">原图</option><option value="1">1 : 1</option><option value="1.7777778">16 : 9</option><option value="0.8">4 : 5</option></select></label>
<div id="crop"></div><hr><h3 data-en="Adjustments">色彩</h3><div id="sliders"></div></aside></main>
<footer id="size"></footer>`,
  css:String.raw`main{display:grid;grid-template-columns:minmax(0,1fr) 258px}
section{display:grid;place-items:center;min-height:0;min-width:0;padding:24px;background-color:var(--base);background-image:radial-gradient(var(--strong) 1px,transparent 1px);background-size:16px 16px}
canvas{max-width:100%;max-height:100%;box-shadow:0 3px 18px #0002}
aside{border-left:1px solid var(--line);padding:22px;overflow:auto}h3{margin-bottom:13px}aside div+label,label{margin:16px 0;display:block}
label span{display:inline-block;min-width:40%;font-size:.93rem}output{float:right;color:var(--dim);font-size:.92rem}
input[type=range]{display:block;width:100%;margin:8px 0}hr{border:0;border-top:1px solid var(--line);margin:20px 0}`,
  script:String.raw`let photo=null,angle=0,flip=false
const canvas=$('image'),context=canvas.getContext('2d'),settings={}
for(const [key,label,min,max,initial] of [['position',t('裁剪位置','Position'),0,100,50],['size',t('缩放','Scale'),10,100,100],['brightness',t('亮度','Brightness'),20,180,100],['contrast',t('对比度','Contrast'),10,200,100],['saturate',t('饱和度','Saturation'),0,200,100]]){
  const row=el('label'),input=el('input'),result=el('output')
  input.type='range';input.min=min;input.max=max;input.defaultValue=initial;input.value=initial
  input.id='adjust-'+key;settings[key]=input
  input.oninput=()=>{result.textContent=input.value+'%';draw()}
  result.textContent=initial+'%';row.append(el('span',label),result,input);$(key==='position'||key==='size'?'crop':'sliders').append(row)
}
function draw(){
  if(!photo)return
  const w=photo.naturalWidth,h=photo.naturalHeight,ratio=+$('aspect').value||w/h
  const cw=Math.min(w,h*ratio),ch=Math.min(h,w/ratio)
  const pos=+settings.position.value/100
  const scale=(+settings.size.value/100)*Math.min(1,3000/Math.max(cw,ch))
  const width=Math.max(1,Math.round(cw*scale)),height=Math.max(1,Math.round(ch*scale))
  canvas.width=angle%2?height:width;canvas.height=angle%2?width:height
  context.translate(canvas.width/2,canvas.height/2)
  context.rotate(angle*Math.PI/2);context.scale(flip?-1:1,1)
  context.filter=['brightness','contrast','saturate'].map(k=>k+'('+settings[k].value+'%)').join(' ')
  context.drawImage(photo,(w-cw)*pos,(h-ch)*pos,cw,ch,-width/2,-height/2,width,height)
  $('size').textContent=w+' × '+h+'  →  '+canvas.width+' × '+canvas.height+' px'
}
$('open').onclick=$('pick').onclick=async()=>load(await plugin.openFile('image'))
plugin.initialFile().then(load)
async function load(file){
  if(!file)return
  const picture=new Image();picture.src=file.data;await picture.decode()
  if(picture.naturalWidth*picture.naturalHeight>25000000)return say(t('图像尺寸过大','Image too large'))
  photo=picture;$('file').textContent=file.name;$('pick').hidden=true;canvas.hidden=false;$('save').disabled=false;draw()
}
$('aspect').onchange=draw
$('rotate').onclick=()=>{angle=(angle+1)%4;draw()}
$('mirror').onclick=()=>{flip=!flip;draw()}
$('reset').onclick=()=>{angle=0;flip=false;$('aspect').value='0';for(const s of Object.values(settings)){s.value=s.defaultValue;s.previousElementSibling.textContent=s.value+'%'}draw()}
$('save').onclick=()=>downloadCanvas(canvas,'edited.png')`,
})
