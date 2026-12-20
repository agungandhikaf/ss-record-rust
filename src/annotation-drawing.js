export function rectangle(a,b){let x=Math.floor(Math.min(a.x,b.x)),y=Math.floor(Math.min(a.y,b.y));return{x,y,width:Math.ceil(Math.max(a.x,b.x))-x,height:Math.ceil(Math.max(a.y,b.y))-y};}
export function drawAnnotation(ctx,r){const {x,y,width:w,height:h,a,b,color,tool,widthPx:t}=r;ctx.save();ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=t;ctx.lineCap='round';ctx.lineJoin='round';
 if(tool==='rectangle')ctx.strokeRect(x+t/2,y+t/2,Math.max(0,w-t),Math.max(0,h-t));
 else if(tool==='circle'){ctx.beginPath();ctx.ellipse(x+w/2,y+h/2,Math.max(1,w/2),Math.max(1,h/2),0,0,Math.PI*2);ctx.stroke();}
 else if(tool==='arrow'){const angle=Math.atan2(b.y-a.y,b.x-a.x),len=Math.max(12,t*4);ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.lineTo(b.x-len*Math.cos(angle-.55),b.y-len*Math.sin(angle-.55));ctx.moveTo(b.x,b.y);ctx.lineTo(b.x-len*Math.cos(angle+.55),b.y-len*Math.sin(angle+.55));ctx.stroke();}
 else if(tool==='highlight'){ctx.globalAlpha=.32;ctx.fillStyle='#facc15';ctx.fillRect(x,y,w,h);}
 else if(tool==='redact'){ctx.fillStyle='#111111';ctx.fillRect(x,y,w,h);}
 else if(tool==='pixelate'&&w>0&&h>0){const small=document.createElement('canvas');small.width=Math.max(1,Math.ceil(w/16));small.height=Math.max(1,Math.ceil(h/16));small.getContext('2d').drawImage(ctx.canvas,x,y,w,h,0,0,small.width,small.height);ctx.imageSmoothingEnabled=false;ctx.drawImage(small,x,y,w,h);}
 else if(tool==='text'&&r.text){ctx.font=`${Math.max(16,t*6)}px sans-serif`;ctx.textBaseline='top';ctx.fillText(r.text,x,y);}
 else if(tool==='number'){const radius=Math.max(12,t*5);ctx.beginPath();ctx.arc(a.x,a.y,radius,0,Math.PI*2);ctx.fill();ctx.fillStyle='#fff';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font=`bold ${radius}px sans-serif`;ctx.fillText(String(r.number),a.x,a.y);}
 ctx.restore();}
