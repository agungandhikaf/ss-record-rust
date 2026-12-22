import { invoke } from '@tauri-apps/api/tauri';
import { listen } from '@tauri-apps/api/event';
import { rectangle, drawAnnotation } from './annotation-drawing.js';

const $ = selector => document.querySelector(selector);
const isMac = navigator.platform.toLowerCase().includes('mac');
const editor = $('#markEditor'), canvas = $('#markCanvas'), toolbar = $('#captureToolbar');

// Only the captured image and annotations are rendered into the evidence.
// The selection border, dim outside region, and toolbar are display-only.
let token = null, loading = false, reload = false, markActive = false, markSaving = false;
let markImage = null, cropCanvas = null;
let captureArea = false, selecting = false, areaSelection = null, editorCrop = null;
let markRects = [], markRedo = [], markStart = null, markPreview = null, activePointer = null;
let collapsed = false, manualSide = null, markTool = 'rectangle';
let redrawFrame = null;

const paths = {
  rectangle:'<rect x="4" y="4" width="16" height="16" rx="1.5"/>',
  circle:'<circle cx="12" cy="12" r="8"/>',
  arrow:'<path d="M5 19 19 5M7 5h12v12"/>',
  text:'<path d="M4 6h16M12 6v13M8 19h8"/>',
  highlight:'<path d="m5 14 9-9 5 5-9 9H5zM13 6l5 5M3 21h18"/>',
  pixelate:'<path d="M4 4h16v16H4zM4 10h16M4 15h16M10 4v16M15 4v16"/>',
  number:'<circle cx="12" cy="12" r="8"/><path d="m10 9 2-2v10m-3 0h6"/>',
  redact:'<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M7 9h10M7 12h10M7 15h10" stroke-width="3"/>',
  scan:'<path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/><rect x="8" y="8" width="8" height="8" stroke-dasharray="2 2"/>',
  move:'<path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4"/>',
  'chevron-down':'<path d="m6 9 6 6 6-6"/>',
  'chevron-up':'<path d="m6 15 6-6 6 6"/>',
  undo:'<path d="m9 6-5 5 5 5M4 11h10a5 5 0 0 1 5 5v2"/>',
  redo:'<path d="m15 6 5 5-5 5m5-5H10a5 5 0 0 0-5 5v2"/>',
  copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  x:'<path d="m6 6 12 12M18 6 6 18"/>',
  check:'<path d="m5 12 4 4L19 6"/>'
};
const tools = [
  ['rectangle','Rect','R','Rectangle'], ['circle','Circle','O','Circle'],
  ['arrow','Arrow','A','Arrow'], ['text','Text','T','Text'],
  ['highlight','Highlight','H','Highlight'], ['pixelate','Pixelate','B','Pixelate'],
  ['number','Number','N','Number stamp'], ['redact','Redact','X','Redact']
];
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || ''}</svg>`;
}
for (const node of document.querySelectorAll('[data-icon]')) node.innerHTML = icon(node.dataset.icon);

function validArea(r) { return !!r && r.width >= 4 && r.height >= 4; }
function readyToMark() { return markActive && !selecting && (!captureArea || validArea(editorCrop)); }

function editorError(error) {
  const el = $('#captureError');
  el.textContent = String(error);
  el.classList.remove('hidden');
  placeToolbar();
}

function setCollapsed(value) {
  collapsed = !!value && !selecting;
  toolbar.dataset.collapsed = String(collapsed);
  const button = $('#collapseToolbarBtn');
  button.querySelector('.capture-icon').innerHTML = icon(collapsed ? 'chevron-up' : 'chevron-down');
  button.title = collapsed ? 'Expand toolbar (F2)' : 'Minimize toolbar (F2)';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-expanded', String(!collapsed));
  placeToolbar();
}

function setMarkTool(tool, focusText = true) {
  const info = tools.find(t => t[0] === tool);
  if (!info) return;
  markTool = tool;
  for (const button of $('#toolButtons').children) {
    const active = button.dataset.tool === tool;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  $('#compactToolIcon').innerHTML = icon(tool);
  $('#compactToolLabel').textContent = info[1];
  $('#compactTool').title = `${info[3]} (${info[2]})`;
  $('#textToolField').classList.toggle('hidden', tool !== 'text');
  if (tool === 'text' && focusText) {
    setCollapsed(false);
    $('#markText').focus({preventScroll:true});
  }
  placeToolbar();
}

function resetTools() {
  markRects = []; markRedo = []; markStart = null; markPreview = null;
  $('#markColor').value = '#ef4444';
  $('#markWidth').value = '3';
  $('#markText').value = '';
  setMarkTool('rectangle', false);
}

function updateControls() {
  const ready = readyToMark();
  toolbar.dataset.phase = selecting ? 'select' : 'mark';
  $('#editorTitle').textContent = captureArea ? 'Selected Area' : 'Capture + Mark';
  $('#editorHint').classList.toggle('hidden', !selecting);
  $('#areaDimensions').classList.toggle('hidden', !captureArea || selecting || !validArea(editorCrop));
  $('#areaDimensions').textContent = validArea(editorCrop) ? `${editorCrop.width} × ${editorCrop.height} px` : '';
  $('#reselectBtn').classList.toggle('hidden', !captureArea || selecting);
  $('#markSaveBtn').disabled = !ready || markSaving;
  $('#markCopyBtn').disabled = !ready || markSaving;
  $('#markCancelBtn').disabled = markSaving;
  $('#markUndoBtn').disabled = !ready || !markRects.length || markSaving;
  $('#markRedoBtn').disabled = !ready || !markRedo.length || markSaving;
  $('#reselectBtn').disabled = !ready || markSaving;
  $('#collapseToolbarBtn').disabled = markSaving;
  $('#moveToolbarBtn').disabled = markSaving;
  $('#markColor').disabled = markSaving;
  $('#markWidth').disabled = markSaving;
  $('#markText').disabled = markSaving;
  for (const b of $('#toolButtons').children) b.disabled = markSaving || !ready;
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
function screenPoint(event) {
  const b = canvas.getBoundingClientRect();
  if (!b.width || !b.height) return {x:0,y:0};
  return {x:clamp((event.clientX-b.left)*canvas.width/b.width,0,canvas.width),
          y:clamp((event.clientY-b.top)*canvas.height/b.height,0,canvas.height)};
}
function inCrop(p) {
  const r = editorCrop;
  return !r || (p.x >= r.x && p.x <= r.x+r.width && p.y >= r.y && p.y <= r.y+r.height);
}
function annotationPoint(event) {
  const p = screenPoint(event), r = editorCrop;
  return r ? {x:clamp(p.x-r.x,0,r.width), y:clamp(p.y-r.y,0,r.height)} : p;
}
function annotation(a,b) {
  return {...rectangle(a,b),a,b,tool:markTool,color:$('#markColor').value,
    widthPx:Number($('#markWidth').value),text:$('#markText').value,
    number:1+markRects.filter(r=>r.tool==='number').length};
}

function drawMarks(context) {
  for (const r of markRects) drawAnnotation(context,r);
  if (markPreview) drawAnnotation(context,markPreview);
}
function drawDim(context) {
  context.fillStyle = 'rgba(0,0,0,.55)';
  context.fillRect(0,0,canvas.width,canvas.height);
}
function drawSelectionBorder(context,r) {
  context.save();
  context.strokeStyle = '#82A9EE';
  context.lineWidth = Math.max(2, canvas.width / 1000);
  context.strokeRect(r.x,r.y,r.width,r.height);
  context.restore();
}
function cancelScheduledRedraw() {
  if (redrawFrame !== null) cancelAnimationFrame(redrawFrame);
  redrawFrame = null;
}
function scheduleRedraw() {
  if (redrawFrame !== null) return;
  redrawFrame = requestAnimationFrame(() => {
    redrawFrame = null;
    redrawMarks();
  });
}
function redrawMarks() {
  // Pointer events can arrive faster than the display refresh rate. Keep the
  // latest coordinates, but draw at most once per animation frame. Direct
  // redraws (pointerup/save/cancel) must flush the final state immediately.
  cancelScheduledRedraw();
  if (!markImage) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(markImage,0,0);
  if (captureArea) {
    drawDim(ctx);
    const r = selecting ? areaSelection : editorCrop;
    if (r?.width && r?.height) {
      if (selecting) {
        ctx.drawImage(markImage,r.x,r.y,r.width,r.height,r.x,r.y,r.width,r.height);
      } else if (cropCanvas) {
        const cropCtx = cropCanvas.getContext('2d');
        cropCtx.clearRect(0,0,r.width,r.height);
        cropCtx.drawImage(markImage,r.x,r.y,r.width,r.height,0,0,r.width,r.height);
        drawMarks(cropCtx);
        ctx.drawImage(cropCanvas,r.x,r.y);
      }
      drawSelectionBorder(ctx,r);
    }
  } else {
    drawMarks(ctx);
  }
  updateControls();
}
function fitCanvas() {
  if (!markImage) return;
  // Use viewport-relative dimensions, not a cached pixel size from the
  // previously hidden window. The canvas fits on the first layout frame,
  // including when a monitor's resolution changes.
  const ratio = canvas.width / canvas.height;
  canvas.style.width = `min(100vw, ${100 * ratio}vh)`;
  canvas.style.height = `min(100vh, ${100 / ratio}vw)`;
}

// Choose an outside edge of the selected rectangle whenever space permits.
// If every edge overlaps, use the position that covers the fewest pixels.
function placeToolbar() {
  if (!markActive || editor.classList.contains('hidden')) return;
  const w=toolbar.offsetWidth,h=toolbar.offsetHeight;
  if (!w || !h) return;
  const vw=window.innerWidth,vh=window.innerHeight,margin=14,gap=10;
  const position=(x,y)=>({x:clamp(x,margin,vw-w-margin),y:clamp(y,margin,vh-h-margin)});
  const top=position((vw-w)/2,margin), bottom=position((vw-w)/2,vh-h-margin);
  let best=manualSide==='top'?top:bottom;
  if (!manualSide && captureArea && !selecting && validArea(editorCrop)) {
    const b=canvas.getBoundingClientRect(),r=editorCrop;
    const sx=b.width/canvas.width,sy=b.height/canvas.height;
    const l=b.left+r.x*sx,t=b.top+r.y*sy,rr=l+r.width*sx,bb=t+r.height*sy;
    const cx=(l+rr-w)/2,cy=(t+bb-h)/2;
    const candidates=[
      position(cx,bb+gap),position(cx,t-h-gap),
      position(rr+gap,cy),position(l-w-gap,cy),
      bottom,top,position(margin,margin),position(vw-w-margin,margin),
      position(margin,vh-h-margin),position(vw-w-margin,vh-h-margin)
    ];
    const intersection=p=>Math.max(0,Math.min(p.x+w,rr)-Math.max(p.x,l))*Math.max(0,Math.min(p.y+h,bb)-Math.max(p.y,t));
    best=candidates.reduce((a,b)=>intersection(b)<intersection(a)?b:a);
  }
  toolbar.style.left=`${Math.round(best.x)}px`;
  toolbar.style.top=`${Math.round(best.y)}px`;
}
window.addEventListener('resize',()=>{fitCanvas();placeToolbar();});

function finishSelection() {
  if (!validArea(areaSelection)) {
    areaSelection = null;
    redrawMarks();
    placeToolbar();
    return;
  }
  // Preserve original screen coordinates; the cropped offscreen canvas has
  // exactly the source pixel dimensions Rust expects when saving.
  editorCrop = {...areaSelection};
  areaSelection = null;
  cropCanvas = document.createElement('canvas');
  cropCanvas.width = editorCrop.width;
  cropCanvas.height = editorCrop.height;
  selecting = false;
  manualSide = null;
  resetTools();
  setCollapsed(false);
  redrawMarks();
  placeToolbar();
}
function reselectArea() {
  if (!captureArea || !readyToMark() || markSaving) return;
  // Existing marks are not discarded until a valid new selection is made.
  selecting = true; areaSelection = null;
  markStart = markPreview = null;
  manualSide = null;
  $('#captureError').classList.add('hidden');
  setCollapsed(false);
  redrawMarks();
  placeToolbar();
}
function undo() {
  if (!readyToMark() || markSaving) return;
  if (markRects.length) markRedo.push(markRects.pop());
  redrawMarks();
}
function redo() {
  if (!readyToMark() || markSaving) return;
  if (markRedo.length) markRects.push(markRedo.pop());
  redrawMarks();
}
function releasePointer() {
  const id=activePointer;
  activePointer=null;
  if (id!==null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  toolbar.classList.remove('dragging');
}
canvas.addEventListener('pointerdown',event=>{
  if (!markActive || markSaving || event.button!==0 || activePointer!==null) return;
  const p=screenPoint(event);
  if (!selecting && !inCrop(p)) return;
  if (!selecting && !readyToMark()) return;
  event.preventDefault();
  editor.focus({preventScroll:true});
  activePointer=event.pointerId;
  canvas.setPointerCapture(activePointer);
  markStart=selecting?p:annotationPoint(event);
  if (selecting) areaSelection=null;
  toolbar.classList.add('dragging');
});
canvas.addEventListener('pointermove',event=>{
  if (!markStart || activePointer!==event.pointerId) return;
  if (selecting) areaSelection=rectangle(markStart,screenPoint(event));
  else markPreview=annotation(markStart,annotationPoint(event));
  scheduleRedraw();
});
canvas.addEventListener('pointerup',event=>{
  if (!markStart || activePointer!==event.pointerId) return;
  if (selecting) {
    areaSelection=rectangle(markStart,screenPoint(event));
    markStart=null;markPreview=null;
    releasePointer();
    finishSelection();
  } else {
    const r=annotation(markStart,annotationPoint(event));
    if (r.tool==='number' || (r.tool==='text'&&r.text.trim()) || r.width>=4 || r.height>=4) {
      markRects.push(r);markRedo=[];
    }
    markStart=null;markPreview=null;
    releasePointer();
    redrawMarks();
  }
});
function cancelPointer(event) {
  if (activePointer!==event.pointerId) return;
  markStart=null;markPreview=null;
  if (selecting) areaSelection=null;
  releasePointer();
  redrawMarks();
}
canvas.addEventListener('pointercancel',cancelPointer);
canvas.addEventListener('lostpointercapture',cancelPointer);

for (const [tool,label,key,full] of tools) {
  const b=document.createElement('button');
  b.type='button';b.dataset.tool=tool;b.title=`${full} (${key})`;
  b.setAttribute('aria-label',b.title);b.setAttribute('aria-pressed','false');
  b.innerHTML=`<span class="capture-icon">${icon(tool)}</span><span>${label}</span>`;
  b.onclick=()=>{if(readyToMark()&&!markSaving)setMarkTool(tool);};
  $('#toolButtons').append(b);
}
$('#markUndoBtn').title=`Undo (${isMac?'⌘':'Ctrl'}+Z)`;
$('#markRedoBtn').title=`Redo (${isMac?'⌘':'Ctrl'}+Shift+Z)`;
$('#markUndoBtn').onclick=undo;
$('#markRedoBtn').onclick=redo;
$('#reselectBtn').onclick=reselectArea;
$('#collapseToolbarBtn').onclick=()=>{if(readyToMark()&&!markSaving)setCollapsed(!collapsed);};
$('#moveToolbarBtn').onclick=()=>{
  if(markSaving)return;
  const r=toolbar.getBoundingClientRect();
  manualSide=r.top+r.height/2>window.innerHeight/2?'top':'bottom';
  placeToolbar();
};
$('#markCopyBtn').onclick=()=>finish('copy');
$('#markSaveBtn').onclick=()=>finish('save');
$('#markCancelBtn').onclick=()=>finish('cancel');
document.addEventListener('keydown',event=>{
  if (!markActive || markSaving) return;
  const key=event.key.toLowerCase(),mod=isMac?event.metaKey:event.ctrlKey;
  if (key==='escape') {event.preventDefault();void finish('cancel');return;}
  if (['INPUT','TEXTAREA','SELECT'].includes(event.target.tagName)) return;
  if (key==='enter'&&!event.repeat) {event.preventDefault();void finish('save');return;}
  if (!readyToMark()) return;
  if (mod&&key==='z') {event.preventDefault();event.shiftKey?redo():undo();return;}
  if (mod||event.altKey) return;
  if (key==='c') {event.preventDefault();void finish('copy');return;}
  if (key==='s'&&captureArea) {event.preventDefault();reselectArea();return;}
  if (key==='f2') {event.preventDefault();setCollapsed(!collapsed);return;}
  const tool=tools.find(t=>t[2].toLowerCase()===key);
  if (tool) {event.preventDefault();setMarkTool(tool[0]);}
},true);

function resetLabels() {
  $('#saveLabel').textContent='Save';
  $('#copyLabel').textContent='Copy';
  $('#cancelLabel').textContent='Esc';
  $('#copyLabel').classList.add('expanded-only');
  $('#cancelLabel').classList.add('expanded-only');
}
function clearEditor() {
  cancelScheduledRedraw();
  releasePointer();
  markActive=false;markSaving=false;token=null;
  markImage=cropCanvas=null;
  markStart=markPreview=areaSelection=editorCrop=null;
  markRects=[];markRedo=[];
  canvas.width=canvas.height=1;
  resetLabels();
  editor.classList.add('hidden');
}
async function finish(action,initializationError=null) {
  if (!token || markSaving) return;
  if (action!=='cancel' && !readyToMark()) return;
  markSaving=true;
  const activeToken=token;
  $('#captureError').classList.add('hidden');
  let warningTimer;
  try {
    markStart=markPreview=null;
    releasePointer();
    redrawMarks();
    updateControls();
    const label = action==='cancel'?$('#cancelLabel'):action==='copy'?$('#copyLabel'):$('#saveLabel');
    label.textContent=action==='cancel'?'Closing…':action==='copy'?'Copying…':'Saving…';
    // Status must be visible even for an icon-only action in compact mode.
    label.classList.remove('expanded-only');
    placeToolbar();
    warningTimer=setTimeout(()=>{
      if(markSaving&&token===activeToken)editorError('Editor belum menerima respons. Tunggu sebentar. Jika tetap tidak merespons, Quit MyTBC dari menu bar / system tray.');
    },10000);
    const renderedPng=action==='cancel'||!markRects.length?null:(captureArea?cropCanvas:canvas).toDataURL('image/png');
    // Keep the previous IPC fix: "error" is a reserved Tauri v1 envelope key.
    await invoke('finish_capture_editor',{
      token:activeToken,action,renderedPng,
      crop:action==='cancel'?null:editorCrop,
      initializationError
    });
    if (token===activeToken)clearEditor();
  } catch (error) {
    if (token===activeToken)editorError(error);
  } finally {
    clearTimeout(warningTimer);
    if (token===activeToken||token===null) {
      resetLabels();
      markSaving=false;
      if(token===activeToken&&markActive){redrawMarks();placeToolbar();}
    }
  }
}
async function decodeImage(data) {
  const img=new Image();
  img.src=data;
  await img.decode();
  return img;
}
// A hidden webview may never receive requestAnimationFrame. Only wait for a
// paint when it reports visible, and bound that wait so presentation cannot
// depend on an animation callback (especially on macOS Spaces).
function waitForInitialPaint() {
  if (document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    let frame = null;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (frame !== null) cancelAnimationFrame(frame);
      resolve();
    };
    const timeout = setTimeout(done, 48);
    frame = requestAnimationFrame(() => {
      if (!finished) frame = requestAnimationFrame(done);
    });
  });
}
async function update() {
  if (loading) {reload=true;return;}
  loading=true;
  try {
    const draft=await invoke('get_capture_editor_draft');
    if(!draft || token===draft.token)return;
    clearEditor();
    token=draft.token;
    document.documentElement.dataset.theme=draft.theme==='dark'?'dark':'light';
    $('#captureError').classList.add('hidden');
    captureArea=!!draft.areaMode;
    selecting=captureArea;
    manualSide=null;
    resetTools();
    const img=await decodeImage(draft.dataUrl);
    if(token!==draft.token)return;
    markImage=img;
    canvas.width=img.naturalWidth||img.width;
    canvas.height=img.naturalHeight||img.height;
    markActive=true;
    fitCanvas();
    editor.classList.remove('hidden');
    setCollapsed(false);
    redrawMarks();
    placeToolbar();
    void canvas.offsetWidth;
    await waitForInitialPaint();
    if(token!==draft.token || markSaving) return;
    if(!await invoke('present_capture_editor',{token:draft.token})) {
      if(token===draft.token)clearEditor();
    } else if(token===draft.token&&markActive) {
      editor.focus({preventScroll:true});
      placeToolbar();
    }
  } catch (error) {
    console.warn('Capture editor:',error);
    if(token)await finish('cancel',String(error));
  } finally {
    loading=false;
    if(reload){reload=false;void update();}
  }
}
async function init() {
  await listen('capture-editor-update',()=>void update());
  await listen('capture-editor-cancel',()=>void finish('cancel'));
  await update();
}
void init().catch(console.warn);
