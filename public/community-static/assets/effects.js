(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.querySelector('#space');
  if (canvas && !reduced) {
    const ctx = canvas.getContext('2d'); let stars=[]; let w=0,h=0;
    const resize=()=>{const r=Math.min(devicePixelRatio||1,2);w=innerWidth;h=innerHeight;canvas.width=w*r;canvas.height=h*r;ctx.setTransform(r,0,0,r,0,0);stars=Array.from({length:Math.min(130,Math.floor(w*h/6000))},()=>({x:Math.random()*w,y:Math.random()*h,r:Math.random()*2.2+.35,v:Math.random()*.22+.04,p:Math.random()*6.28}))};
    const draw=()=>{ctx.clearRect(0,0,w,h);stars.forEach(s=>{s.y-=s.v;if(s.y<-5){s.y=h+5;s.x=Math.random()*w}s.p+=.025;const a=.22+Math.sin(s.p)*.35;ctx.beginPath();ctx.arc(s.x,s.y,s.r,0,6.28);ctx.fillStyle=`rgba(225,238,255,${Math.max(.08,a)})`;ctx.shadowColor=s.r>1.4?'#9fd7ff':'transparent';ctx.shadowBlur=s.r>1.4?12:0;ctx.fill()});requestAnimationFrame(draw)};
    resize();addEventListener('resize',resize,{passive:true});requestAnimationFrame(draw);
  }
  const toast=document.querySelector('.toast');
  const notify=(text)=>{toast.textContent=text;toast.classList.add('show');clearTimeout(notify.timer);notify.timer=setTimeout(()=>toast.classList.remove('show'),1800)};
  const share=async(title,url)=>{try{if(navigator.share)await navigator.share({title,url});else{await navigator.clipboard.writeText(url);notify('تم نسخ الرابط')}}catch(e){if(e.name!=='AbortError')notify('تعذر فتح المشاركة')}};
  document.querySelector('[data-share-page]')?.addEventListener('click',()=>share('DevPlay Studio',location.href));
  document.querySelectorAll('[data-share-url]').forEach(btn=>btn.addEventListener('click',()=>share(btn.dataset.shareTitle,btn.dataset.shareUrl)));
  const modal=document.querySelector('.qr-modal');document.querySelector('[data-qr]')?.addEventListener('click',()=>modal.showModal());document.querySelector('.close-modal')?.addEventListener('click',()=>modal.close());modal?.addEventListener('click',e=>{if(e.target===modal)modal.close()});
  const infoModal=document.querySelector('.info-modal');
  document.querySelectorAll('.info-link').forEach(btn=>btn.addEventListener('click',()=>{
    infoModal.querySelector('h3').textContent=btn.dataset.infoTitle;
    infoModal.querySelector('[data-info-about]').textContent=btn.dataset.infoAbout;
    infoModal.querySelector('[data-info-benefit]').textContent=btn.dataset.infoBenefit;
    infoModal.querySelector('[data-info-audience]').textContent=btn.dataset.infoAudience;
    infoModal.showModal();
  }));
  document.querySelector('.close-info')?.addEventListener('click',()=>infoModal.close());
  infoModal?.addEventListener('click',e=>{if(e.target===infoModal)infoModal.close()});
})();
