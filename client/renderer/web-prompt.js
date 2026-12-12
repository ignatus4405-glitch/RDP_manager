'use strict';
(async()=>{
  const form=document.getElementById('form'),field=document.getElementById('value'),submit=document.getElementById('submit');
  try { const options=await window.webPrompt.options();document.getElementById('message').textContent=options.message;field.value=options.defaultValue;field.select(); }
  catch { form.hidden=true;return; }
  let sent=false;
  async function finish(value){if(sent)return;sent=true;submit.disabled=true;try{await window.webPrompt.submit(value);}catch{window.close();}}
  form.addEventListener('submit',event=>{event.preventDefault();void finish(field.value);});
  document.getElementById('cancel').addEventListener('click',()=>void finish(null));
  document.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();void finish(null);}});
})();
