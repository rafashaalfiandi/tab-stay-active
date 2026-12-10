const $=id=>document.getElementById(id);
let tab=null,state={},busy=false;
function render(){
 const entry=tab&&state[tab.id], button=$('toggle');
 button.disabled=busy||!tab; button.classList.toggle('on',!!entry?.ok); button.classList.toggle('off',!entry?.ok);
 button.setAttribute('aria-pressed',String(!!entry?.ok));
 button.querySelector('.label').textContent=entry?'MATIKAN':'AKTIFKAN';
 button.querySelector('.hint').textContent=entry?'Lepaskan perlindungan tab':'Cegah pembuangan otomatis tab';
 $('status').textContent=entry?(entry.ok?'Perlindungan discard aktif.':'Perlindungan belum aktif: '+entry.error):'Tidak aktif';
 $('status').classList.toggle('err',!!entry&&!entry.ok);
 const ids=Object.keys(state); $('count').textContent=ids.length; $('listWrap').hidden=!ids.length; $('list').replaceChildren();
 for(const id of ids){const li=document.createElement('li'),name=document.createElement('span'),b=document.createElement('button');name.className='t';name.textContent=state[id].title; b.textContent='OFF';b.disabled=busy;b.onclick=()=>run({type:'SET',tabId:Number(id),enabled:false});li.append(name,b);$('list').append(li);}
 $('disableAll').disabled=busy; $('repair').disabled=busy;
}
async function run(msg){if(busy)return;busy=true;render();let timer;try{const res=await Promise.race([chrome.runtime.sendMessage(msg),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Respons terlambat; muat ulang status sebelum mencoba lagi.')),10000);})]);if(!res||res.error)throw Error(res?.error||'Tidak ada respons');state=res.state;render();}catch(e){$('status').textContent=e.message;$('status').classList.add('err');}finally{clearTimeout(timer);busy=false;$('toggle').disabled=!tab;$('disableAll').disabled=false;$('repair').disabled=false;for(const b of $('list').querySelectorAll('button'))b.disabled=false;}}
$('toggle').onclick=()=>{if(tab)run({type:'SET',tabId:tab.id,enabled:!state[tab.id]});};
$('disableAll').onclick=()=>run({type:'DISABLE_ALL'});$('repair').onclick=()=>run({type:'REPAIR_NOW'});
(async()=>{try{[tab]=await chrome.tabs.query({active:true,currentWindow:true});$('tabTitle').textContent=tab?.title||'Tidak ada tab';await run({type:'GET_STATE'});}catch(e){$('status').textContent=e.message;}})();
