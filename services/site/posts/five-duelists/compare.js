// Original frames. The archive has different cameras at each date.
(() => {
  function enableZoom(frame, image, standalone=false) {
    const levels = [1, 1.5, 2, 3, 4, 6];
    const target = standalone ? image : frame;
    const controls = document.createElement('span');
    controls.style.cssText='display:flex;gap:3px;justify-content:center;padding:6px;background:#171b20';
    if (standalone) {
      frame.style.display='block';
      frame.style.position='relative';
      frame.style.overflow='hidden';
      controls.style.cssText+=';position:absolute;right:6px;bottom:6px;border-radius:8px';
      frame.append(controls);
      target.tabIndex=0;
      target.setAttribute('role','button');
      target.onkeydown=e=>{
        if(['Enter',' '].includes(e.key)){e.preventDefault();target.click()}
      };
    } else frame.after(controls);
    function control(label, text) {
      const button=document.createElement('button');
      button.type='button';
      button.setAttribute('aria-label',label);
      button.title=label;
      button.textContent=text;
      button.style.cssText='font:600 15px system-ui;min-width:40px;min-height:36px;color:white;background:#30363e;border:0;border-radius:6px;cursor:pointer';
      controls.append(button);
      return button;
    }
    const minus=control('Zoom out','−'), reset=control('Reset zoom','1×'), plus=control('Zoom in','+');
    const max=levels.at(-1);
    let scale=1, x=0, y=0, drag=null, moved=false;
    image.draggable=false;
    image.style.transformOrigin='center';
    function paint() {
      const level=scale>1, w=image.clientWidth, h=image.clientHeight;
      const fit=image.naturalWidth ? Math.min(w/image.naturalWidth,h/image.naturalHeight) : 0;
      const bound=(value,limit)=>Math.sign(value)*Math.min(Math.abs(value),Math.max(0,limit/2));
      x=bound(x,image.naturalWidth*fit*scale-w);
      y=bound(y,image.naturalHeight*fit*scale-h);
      image.style.transform=level?'translate('+x+'px,'+y+'px) scale('+scale+')':'none';
      target.style.touchAction=level?'none':'pan-y';
      target.style.cursor=scale===max?'zoom-out':'zoom-in';
      target.title=scale===max?'Reset zoom':'Click to zoom'+(level?' · Drag to pan':'');
      target.setAttribute('aria-label',(standalone?image.alt: 'Image')+' · '+scale+'× · '+target.title);
      reset.textContent=Number(scale.toFixed(2))+'×';
      minus.disabled=reset.disabled=!level;
      plus.disabled=scale===max;
      controls.style.display=standalone&&!level?'none':'flex';
    }
    function zoom(next,event) {
      const rect=frame.getBoundingClientRect();
      const ratio=next/scale;
      const dx=event?.detail?event.clientX-rect.left-rect.width/2:0;
      const dy=event?.detail?event.clientY-rect.top-rect.height/2:0;
      x=dx+(x-dx)*ratio;
      y=dy+(y-dy)*ratio;
      scale=next;
      paint();
    }
    const nextLevel=()=>levels.find(n=>n>scale)??1;
    minus.onclick=()=>zoom(levels.findLast(n=>n<scale)??1);
    plus.onclick=()=>zoom(nextLevel());
    reset.onclick=()=>zoom(1);
    target.onclick=e=>{
      if(moved&&e.detail)return;
      zoom(nextLevel(),e);
    };
    // Capture only two-finger gestures, leaving ordinary page scrolling native.
    let pinch=null;
    function fingers([a,b]) {
      const rect=frame.getBoundingClientRect();
      return {
        cx:(a.clientX+b.clientX-rect.width)/2-rect.left,
        cy:(a.clientY+b.clientY-rect.height)/2-rect.top,
        distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY))
      };
    }
    target.addEventListener('touchstart',e=>{
      if(e.touches.length!==2||![...e.touches].every(t=>target.contains(t.target)))return;
      if(e.cancelable)e.preventDefault();
      drag=null;
      moved=true;
      pinch={...fingers(e.touches),scale,x,y};
    },{passive:false});
    target.addEventListener('touchmove',e=>{
      if(!pinch||e.touches.length!==2)return;
      if(e.cancelable)e.preventDefault();
      const {cx,cy,distance}=fingers(e.touches);
      scale=Math.min(max,Math.max(1,pinch.scale*distance/pinch.distance));
      const ratio=scale/pinch.scale;
      x=cx+(pinch.x-pinch.cx)*ratio;
      y=cy+(pinch.y-pinch.cy)*ratio;
      paint();
    },{passive:false});
    const endPinch=()=>{pinch=null};
    target.addEventListener('touchend',endPinch);
    target.addEventListener('touchcancel',endPinch);
    target.onpointerdown=e=>{
      if(!e.isPrimary||e.button!==0)return;
      moved=false;
      if(scale===1)return;
      drag={id:e.pointerId,left:e.clientX,top:e.clientY,x,y};
      target.setPointerCapture(e.pointerId);
    };
    target.onpointermove=e=>{
      if(drag?.id!==e.pointerId)return;
      const dx=e.clientX-drag.left,dy=e.clientY-drag.top;
      if(!moved&&Math.hypot(dx,dy)<5)return;
      moved=true;
      x=drag.x+dx;y=drag.y+dy;
      paint();
    };
    target.onlostpointercapture=()=>{drag=null};
    image.addEventListener('load',paint);
    new ResizeObserver(paint).observe(frame);
    paint();
    return ()=>zoom(1);
  }
  const game = [
    ['Nov 26', 'Voxel body', {'Front':'nov26-front.webp','Three-quarter':'nov26-angle.webp','Side':'nov26-side.webp'}],
    ['Dec 01', 'Street test', {'Day':'dec01-day.webp','Night':'dec01-night.webp'}],
    ['Dec 03', 'Lighting test', {'Wet road':'dec03-6.webp','Headlights':'dec03-14.webp','Taillights':'dec03-12.webp'}],
    ['Dec 18', 'Toro Furia 60', {'Day front':'dec18-day-front.jpg','Day rear':'dec18-day-rear.jpg','Night front':'dec18-night-front.jpg','Braking':'dec18-night-rear-brake.jpg'}]
  ];
  const workshop = [
    ['Dec 05','Body check',{'Five views':'body.webp','Surface normals':'normals.webp'}],
    ['Dec 10','Panel seams',{'Side':'seam.webp','Door detail':'panel.webp'}],
    ['Dec 18','Hoshi WRT',{'Three-quarter':'hoshi.jpg','Rear':'hoshi-rear.jpg'}]
  ];
  const angles = {
    'Front ¾':'front_left_34', 'Rear ¾':'rear_left_34_high', 'Right ¾':'front_right_34',
    'Front':'ortho_front', 'Side':'ortho_left', 'Rear':'ortho_rear', 'Top':'ortho_top',
    'Cabin':'interior', 'Wheel':'closeup_front_wheel'
  };
  const builds = [
    ...['Low','Medium','High','Xhigh','Persistent'].map((stage,i) => {
      const row = document.querySelectorAll('article tbody tr, #story tbody tr')[i];
      const caption = row ? [1,2,4].map(j => row.cells[j].textContent + (j===2?' tokens':j===4?' API':'')).join('  ·  ') : stage;
      return [stage,caption,Object.fromEntries(Object.entries(angles).map(([name,path])=>[name,stage.toLowerCase()+'-'+path+'.webp']))];
    }),
    ['AI reference','Design target',{'Front ¾':'06_studio_front_left_34.jpg','Rear ¾':'07_studio_rear_left_34_high.jpg',
      'Right ¾':'08_studio_front_right_34_high.jpg','Front':'01_ortho_front.webp','Side':'03_ortho_left.webp',
      'Rear':'02_ortho_rear.webp','Top':'05_ortho_top.jpg','Cabin':'09_interior_cabin.jpg'}],
  ];
  const start = {'history.jpg':null, 'exterior.jpg':'Front ¾', 'rear.jpg':'Rear ¾', 'cabin.jpg':'Cabin'};
  for (const grid of document.querySelectorAll('article img, #story img')) {
    if (grid.closest('[data-comparison]')) continue;
    enableZoom(grid.closest('.vx-recess, figure') || grid.parentElement,grid,true);
    const key = grid.dataset.grid || grid.getAttribute('src').split('/').pop();
    if (!Object.hasOwn(start,key)) continue;
    const archive = !start[key];
    let list = archive ? game : builds, index = 0, angle = start[key];
    const host = document.createElement('div');
    host.dataset.comparison=key;
    host.setAttribute('contenteditable','false');
    const container=grid.closest('figure,p');
    container.after(host);
    const root=host.attachShadow({mode:'open'});
    root.innerHTML = `
      <style>
        :host{display:block;margin:16px auto 32px;width:100%;min-width:0;line-height:normal}
        *{box-sizing:border-box}
        .viewer{font:14px/1.4 system-ui,sans-serif;background:#171b20;color:#f5f5f5;border-radius:12px;overflow:hidden}
        .row,.bar,.steps{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
        .bar{padding:12px;justify-content:space-between}
        .steps{padding:0 12px 12px;gap:4px}
        button,select{font:600 13px system-ui;color:inherit;background:#2c3138;border:0;border-radius:6px;padding:8px 10px;cursor:pointer;min-height:36px}
        .steps button{flex:1 0 auto}
        button:hover,select:hover{background:#424952}
        button:focus-visible,select:focus-visible{outline:2px solid #ffc749;outline-offset:1px}
        button[aria-pressed=true]{background:#ffd056;color:#1c1912}
        button:disabled{opacity:.42;cursor:default}
        .frame{display:grid;place-items:center;width:100%;padding:0;aspect-ratio:16/10;background:#303237;border-radius:0;overflow:hidden;position:relative}
        .frame img{position:absolute;width:100%;height:100%;object-fit:contain}
        .frame:focus-visible{outline-offset:-3px}
        .frame:hover{background:#303237}
        .frame span{font-weight:500;color:#ccc}
        .caption{padding:12px 14px;color:#d6dae0;font-size:13px;font-variant-numeric:tabular-nums}
        strong{color:#fff;font-size:15px;margin-right:10px}
        dialog{padding:0;border:none;width:100%;max-width:none;height:100%;max-height:none;background:#171b20}
        dialog .viewer{display:flex;flex-direction:column;height:100%;border-radius:0;overflow:auto}
        dialog .frame{flex:1;aspect-ratio:auto;min-height:150px}
        dialog::backdrop{background:#111}
        @media(max-width:500px){.bar{padding:8px}.steps{padding:0 8px 8px}button,select{font-size:12px;padding:6px 8px}.caption{padding:9px}.caption strong{display:block}}
      </style>
      <div class="viewer" role="region" aria-label="Image comparison">
        <div class="bar">
          <div class="row"><button class="prev" aria-label="Previous stage">←</button><button class="next" aria-label="Next stage">→</button><span class="number"></span></div>
          <div class="row">
            ${archive?'<select aria-label="Collection"><option>In game</option><option>Workshop</option></select>':''}
            <select class="angle" aria-label="Camera view"></select>
            <button class="expand" aria-label="Expand viewer">⛶ Expand</button>
          </div>
        </div>
        <div class="steps"></div>
        <button class="frame" aria-label="Zoom image"><span></span><img loading="lazy" alt=""></button>
        <div class="caption" aria-live="polite"><strong></strong><span></span></div>
      </div><dialog aria-label="Expanded comparison"></dialog>`;
    const $=s=>root.querySelector(s);
    const viewer=$('.viewer'), modal=$('dialog'), select=$('.angle'), photo=$('img');
    const url = f => window.duelistFrames?.[f] || new URL('views/'+f,grid.src).href;
    photo.onload=()=>{$('.frame span').textContent=''; photo.style.opacity='1'};
    photo.onerror=()=>{$('.frame span').textContent='Image unavailable';photo.style.opacity='0'};
    function draw() {
      const [name,caption,views]=list[index];
      if (archive) resetZoom();
      if (!views[angle]) angle=Object.keys(views)[0];
      select.replaceChildren(...Object.keys(views).map(k=>new Option(k,k,false,k===angle)));
      $('.number').textContent=(index+1)+' / '+list.length;
      [...$('.steps').children].forEach((b,i)=>{
        b.setAttribute('aria-pressed',String(i===index));
        b.disabled=!list[i][2][angle] && list===builds;
        b.title=b.disabled?'No matching reference for this view':list[i][0];
      });
      $('.caption strong').textContent=name;
      $('.caption span').textContent=caption;
      photo.alt=name+' — '+angle;
      photo.style.opacity='0';
      $('.frame span').textContent='Loading…';
      photo.src=url(views[angle]);
    }
    function setup() {
      $('.steps').replaceChildren(...list.map(([name],i)=>{
        const btn=document.createElement('button');
        btn.textContent=name;btn.onclick=()=>{index=i;draw()};return btn;
      }));
      draw();
    }
    function step(delta) {
      do { index=(index+delta+list.length)%list.length } while(list===builds&&!list[index][2][angle]);
      draw();
    }
    $('.prev').onclick=()=>step(-1);
    const resetZoom=enableZoom($('.frame'),photo);
    $('.next').onclick=()=>step(1);
    select.onchange=()=>{resetZoom();angle=select.value;draw()};
    if(archive) $('select').onchange=e=>{resetZoom();list=e.target.selectedIndex?workshop:game;index=0;angle=null;setup()};
    viewer.onkeydown=e=>{
      if(e.target.tagName==='SELECT'||!['ArrowRight','ArrowLeft'].includes(e.key))return;
      e.preventDefault();step(e.key==='ArrowRight'?1:-1);
    };
    const expand=$('.expand');
    expand.onclick=()=>{
      if(modal.open)return modal.close();
      modal.append(viewer);expand.textContent='↙ Close';expand.setAttribute('aria-label','Close viewer');modal.showModal();
      expand.focus();
    };
    modal.onclose=()=>{modal.before(viewer);expand.textContent='⛶ Expand';expand.setAttribute('aria-label','Expand viewer');expand.focus({preventScroll:true})};
    setup();
  }
})();
