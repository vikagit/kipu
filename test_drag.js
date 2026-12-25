// Проверка drag&drop логики Кипу в headless Chromium (Puppeteer-style через CDP)
// Запуск: node test_drag.js
const fs=require('fs');
const path=require('path');
const {spawn}=require('child_process');

const CHROME=process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT=9333;
const FILE='file:///'+path.resolve('index.html').replace(/\\/g,'/');
const USER=path.resolve('.test-profile');

function sleep(ms){return new Promise(r=>setTimeout(r,ms));}
async function cdp(ws,method,params={}){
  const id=++cdp._id;
  return new Promise((res,rej)=>{
    cdp._pending.set(id,{res,rej});
    ws.send(JSON.stringify({id,method,params}));
  });
}
cdp._id=0;cdp._pending=new Map();

function connectWS(url){
  const http=require('http');
  return new Promise((res,rej)=>{
    const req=http.get(url.replace('ws','http').replace(/:\d+/, m=>m),res2=>{});
  });
}
// упрощение: используем raw WebSocket (Node 22+ has global WebSocket)
async function main(){
  fs.rmSync(USER,{recursive:true,force:true});
  const chrome=spawn(CHROME,['--headless=new','--remote-debugging-port='+PORT,
    '--user-data-dir='+USER,'--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore'});
  await sleep(1500);
  // найдём вкладку
  const tabs=await (await fetch('http://127.0.0.1:'+PORT+'/json/list')).json();
  const tab=tabs.find(t=>t.type==='page');
  const ws=new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
  ws.onmessage=ev=>{
    const msg=JSON.parse(ev.data);
    if(msg.id&&cdp._pending.has(msg.id)){
      const p=cdp._pending.get(msg.id);cdp._pending.delete(msg.id);
      if(msg.error)p.rej(new Error(JSON.stringify(msg.error)));else p.res(msg.result);
    }
  };
  await cdp(ws,'Page.enable');
  await cdp(ws,'Runtime.enable');
  const nav=await cdp(ws,'Page.navigate',{url:FILE});
  await sleep(1200);

  async function evalJS(expr){
    const r=await cdp(ws,'Runtime.evaluate',{expression:expr,returnByValue:true,awaitPromise:true});
    if(r.exceptionDetails)throw new Error('JS: '+JSON.stringify(r.exceptionDetails).slice(0,300));
    return r.result.value;
  }

  // 1. старт: 8 списков, грипы отрендерены?
  let n=await evalJS('document.querySelectorAll(".li-row").length');
  console.log('1. списков в сайдбаре:', n);
  let g=await evalJS('document.querySelectorAll(".node .grip").length');
  console.log('   грипов в активном разделе:', g);

  // 2. добавим пункты в «Кино»
  await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');
    addItem(l.id,null,'Фильм А');addItem(l.id,null,'Фильм Б');addItem(l.id,null,'Фильм В');
    S.ui.list=l.id;render();return true;
  })()`);
  const titles=await evalJS(`S.lists.find(x=>x.title==='Кино').items.map(n=>n.text).join(',')`);
  console.log('2. пункты в Кино:', titles);

  // 3. перенос «Фильм А» вниз (после «Фильм Б»): reorderMove(listId,dragId,targetId,before,inside)
  const res1=await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');
    const a=l.items.find(n=>n.text==='Фильм А'), b=l.items.find(n=>n.text==='Фильм Б');
    return reorderMove(l.id,a.id,b.id,false,false);
  })()`);
  console.log('3. перенос А после Б:', res1, '→', await evalJS(`S.lists.find(x=>x.title==='Кино').items.map(n=>n.text).join(',')`));

  // 4. перенос в под-пункт (inside)
  const res2=await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');
    const v=l.items.find(n=>n.text==='Фильм В'), a=l.items.find(n=>n.text==='Фильм А');
    return reorderMove(l.id,v.id,a.id,false,true);
  })()`);
  console.log('4. В внутрь А:', res2, '→ дети А:', await evalJS(`S.lists.find(x=>x.title==='Кино').items.find(n=>n.text==='Фильм А').children.map(n=>n.text).join(',')`));

  // 5. запрет: перенести родителя в его потомка
  const res3=await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');
    const a=l.items.find(n=>n.text==='Фильм А'), c=a.children[0];
    const before=JSON.stringify(S);
    const ok=reorderMove(l.id,a.id,c.id,false,false);
    return ok===false && JSON.stringify(S)===before;
  })()`);
  console.log('5. цикл отклонён и данные не тронуты:', res3);

  // 6. moveList: Сериалы выше Кино
  const res4=await evalJS(`(function(){
    const ser=S.lists.find(x=>x.title==='Сериалы'), kin=S.lists.find(x=>x.title==='Кино');
    const i=S.lists.indexOf(ser);
    return moveList(ser.id,kin.id,true) && S.lists.indexOf(ser)<S.lists.indexOf(kin);
  })()`);
  console.log('6. списки переставлены:', res4, '→', await evalJS('S.lists.map(l=>l.title).slice(0,4).join(", ")'));

  // 7. persist: перезагрузка страницы, порядок тот же?
  await cdp(ws,'Page.navigate',{url:FILE});
  await sleep(900);
  const after=await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');if(!l)return 'нет Кино';
    return l.items.map(n=>n.text+'['+(n.children||[]).map(c=>c.text).join('/')+']').join(', ');
  })()`);
  console.log('7. после перезагрузки — Кино:', after);
  const order=await evalJS('S.lists.map(l=>l.title).slice(0,4).join(", ")');
  console.log('   порядок списков:', order);

  // 8. flatRows: позиции идут 0,1,2...
  const pos=await evalJS(`(function(){
    const l=S.lists.find(x=>x.title==='Кино');
    return flatRows(l).map(r=>r.position).join(',');
  })()`);
  console.log('8. position в строках БД:', pos);

  chrome.kill();
  let fails=0;
  console.log('\nИТОГ: все проверки выше должны быть true/верными');
}
main().catch(e=>{console.error('FATAL',e);process.exit(1);});
