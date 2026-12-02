(() => {
  const parse = s => { const m=(s||'').match(/rgba?\(([^)]+)\)/); if(!m) return null; const p=m[1].split(',').map(Number); return {rgb:p.slice(0,3), a:p.length>3?p[3]:1}; };
  const lum = c => { const [r,g,b]=c.map(v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)}); return 0.2126*r+0.7152*g+0.0722*b; };
  const bgOf = el => { let n=el; while(n&&n!==document.documentElement){ const b=parse(getComputedStyle(n).backgroundColor); if(b&&b.a>0.55) return b.rgb; n=n.parentElement;} return [255,255,255]; };
  const badText=[], clip=[], overlaps=[], dbl=[], weird=[];
  const tb=[];
  document.querySelectorAll('body *').forEach(el=>{
    const cs=getComputedStyle(el); const r=el.getBoundingClientRect();
    if(r.width<1||r.height<1) return;
    if(cs.visibility==='hidden'||cs.display==='none') return;
    const txt=[...el.childNodes].filter(n=>n.nodeType===3&&n.textContent.trim().length>1).map(n=>n.textContent.trim()).join(' ');
    const b=parse(cs.backgroundColor);
    if(b&&b.a>0.55){
      let p=el.parentElement, levels=0;
      while(p&&p!==document.body&&levels<4){ const pb=parse(getComputedStyle(p).backgroundColor); if(pb&&pb.a>0.55){
         const pr=p.getBoundingClientRect();
         const cover=(r.width*r.height)/Math.max(1,pr.width*pr.height);
         if(cover>0.55) dbl.push({t:(txt||el.className.toString()).slice(0,36), tag:el.tagName, par:p.tagName, px:cs.backgroundColor, pp:getComputedStyle(p).backgroundColor, cover:+cover.toFixed(2)});
         break; } p=p.parentElement; levels++; }
    }
    if(!txt) return;
    if(/undefined|NaN|\[object|null\b|lorem|TODO|â€|Ã|�/.test(txt)) weird.push(txt.slice(0,50));
    const fg=parse(cs.color); const bg=bgOf(el);
    if(fg){ const L1=lum(fg.rgb),L2=lum(bg); const ratio=(Math.max(L1,L2)+0.05)/(Math.min(L1,L2)+0.05);
      const fs=parseFloat(cs.fontSize), bold=parseInt(cs.fontWeight)>=600, large=fs>=24||(fs>=18.66&&bold);
      if(ratio<(large?3:4.5)) badText.push({t:txt.slice(0,30), r:+ratio.toFixed(2), fs:+fs.toFixed(1), fg:cs.color, bg:'rgb('+bg.join(',')+')'});
    }
    if(el.scrollWidth>el.clientWidth+2 && ['visible','hidden'].includes(cs.overflowX) && el.clientWidth>0) clip.push({t:txt.slice(0,26), sw:el.scrollWidth, cw:el.clientWidth, ov:cs.overflowX});
    if(el.scrollHeight>el.clientHeight+2 && cs.overflowY==='hidden' && el.clientHeight>0) clip.push({t:txt.slice(0,26), sh:el.scrollHeight, ch:el.clientHeight, v:1});
    tb.push({el, txt, r});
  });
  const leaves=tb.filter(x=>x.el.children.length===0);
  for(let i=0;i<leaves.length;i++)for(let j=i+1;j<leaves.length;j++){
    const a=leaves[i].r,b=leaves[j].r;
    const x=Math.min(a.right,b.right)-Math.max(a.left,b.left), y=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
    if(x>4&&y>4){ const ar=x*y, sm=Math.min(a.width*a.height,b.width*b.height); if(sm>0&&ar/sm>0.4) overlaps.push([leaves[i].txt.slice(0,18),leaves[j].txt.slice(0,18),Math.round(ar/sm*100)+'%']); }
  }
  return {url:location.pathname, nBad:badText.length, badText:badText.slice(0,10), nClip:clip.length, clip:clip.slice(0,8), nDbl:dbl.length, dbl:dbl.slice(0,8), nOv:overlaps.length, ov:overlaps.slice(0,6), weird:[...new Set(weird)].slice(0,6), height:document.body.scrollHeight, overX:document.documentElement.scrollWidth>innerWidth+2};
})()
