// MIT — RafashaCode. Native tab discard protection only.
const KEY = 'protectedTabsV2';
let queue = Promise.resolve();
const serial = fn => { const next = queue.then(fn); queue = next.catch(() => {}); return next; };
async function read() { return (await chrome.storage.session.get(KEY))[KEY] || {}; }
async function save(state) { await chrome.storage.session.set({[KEY]:state}); }
async function badge(id,on) { try { await chrome.action.setBadgeText({tabId:id,text:on?'ON':''}); if(on) await chrome.action.setBadgeBackgroundColor({tabId:id,color:'#18794e'}); } catch {} }
async function set(id,on) {
  if (!Number.isInteger(id) || id < 0) throw Error('ID tab tidak valid');
  const state=await read();
  if(on) {
    const tab=await chrome.tabs.get(id);
    if(!state[id]) { state[id]={previous:tab.autoDiscardable !== false}; await save(state); }
    try { await chrome.tabs.update(id,{autoDiscardable:false}); } catch(e) { throw Error('Perlindungan belum diterapkan: '+e.message); }
  } else if(state[id]) {
    await chrome.tabs.update(id,{autoDiscardable:state[id].previous});
    delete state[id]; await save(state);
  }
  await badge(id,on);
}
async function snapshot(repair=false) {
  const state=await read(), result={};
  for(const id of Object.keys(state)) {
    let tab;
    try { tab=await chrome.tabs.get(Number(id)); } catch { delete state[id]; continue; }
    let error='';
    if(repair && tab.autoDiscardable!==false) { try { tab=await chrome.tabs.update(Number(id),{autoDiscardable:false}); } catch(e) { error=e.message; } }
    const ok=tab.autoDiscardable===false;
    result[id]={title:tab.title||'Tab '+id,ok,error:error||(!ok?'Perlindungan belum aktif':'')};
    await badge(Number(id),ok);
  }
  await save(state); return result;
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !msg || typeof msg!=='object') return false;
  serial(async()=>{
    switch(msg.type){
      case 'GET_STATE': return {state:await snapshot()};
      case 'SET': await set(msg.tabId,msg.enabled===true); break;
      case 'REPAIR_NOW': return {state:await snapshot(true)};
      case 'DISABLE_ALL': { const failures=[]; for(const id of Object.keys(await read())) { try { await set(Number(id),false); } catch(e){failures.push(e.message);} } if(failures.length) throw Error(failures.join('; ')); break; }
      default: throw Error('Perintah tidak dikenal');
    }
    return {state:await snapshot()};
  }).then(reply,e=>reply({error:e.message||String(e)})); return true;
});
chrome.tabs.onRemoved.addListener(id=>{serial(async()=>{const s=await read();delete s[id];await save(s);}).catch(console.error);});
chrome.tabs.onReplaced.addListener((added,removed)=>{serial(async()=>{const s=await read(); if(!s[removed])return; delete s[removed];await save(s);await set(added,true);}).catch(console.error);});
