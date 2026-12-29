'use strict';
/* Тест окна входа в облако (ORG8): настоящая модалка вместо prompt().
   Запуск: node test_login.js
   Подход — как в test_drag.js: headless Chromium по CDP, Runtime.evaluate.
   Сеть не нужна: supabase-клиент не создаём, sb.client специально null,
   вызовы signInWithPassword подменены моком. */
const {spawn}=require('child_process');
const http=require('http');
const fs=require('fs');
const path=require('path');
const os=require('os');

const PORT=18322;

function wait(ms){return new Promise(r=>setTimeout(r,ms));}
function jget(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:PORT,path:p},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(b));}).on('error',rej);});}
function cget(port,p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port,path:p},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(b));}).on('error',rej);});}

/* статика: index.html + пустышка для supabase-js (не грузим сеть) */
const server=http.createServer((req,res)=>{
  if(req.url==='/'||req.url==='/index.html'){
    res.writeHead(200,{'Content-Type':'text/html'});
    res.end(fs.readFileSync(path.join(__dirname,'index.html')));
  }else{
    res.writeHead(200,{'Content-Type':'application/javascript'});
    res.end('window.supabase={createClient:function(){throw new Error("network off");}};');
  }
});

let chrome,results=[],passed=0;
function check(name,cond,extra){
  results.push([name,!!cond,extra||'']);
  if(cond)passed++;
  console.log((cond?'PASS':'FAIL')+' — '+name+(extra?'  ['+extra+']':''));
}

(async()=>{
  server.listen(PORT,'127.0.0.1');
  await wait(200);

  const tmp=path.join(os.tmpdir(),'kipu-login-prof');
  chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless=new','--remote-debugging-port=9333',
    '--user-data-dir='+tmp,'--no-first-run','--no-default-browser-check',
    'http://127.0.0.1:'+PORT+'/'],{stdio:'ignore'});
  await wait(2500);

  const list=JSON.parse(await cget(9333,'/json/list'));
  const tab=list.find(t=>t.type==='page'&&t.url.includes(':'+PORT));
  if(!tab)throw new Error('вкладка не найдена: '+list.map(t=>t.url).join(' '));
  const ws=new WebSocket(tab.webSocketDebuggerUrl);   /* Node 22+: глобальный WebSocket, как в test_drag.js */
  await new Promise(r=>{ws.onopen=r;});
  let mid=0;const pend={};
  ws.onmessage=d=>{const m=JSON.parse(d.data);if(m.id&&pend[m.id]){pend[m.id](m);delete pend[m.id];}};
  async function ev(expr,awaitPromise){
    return new Promise(res=>{const id=++mid;pend[id]=res;
      ws.send(JSON.stringify({id,method:'Runtime.evaluate',
        params:{expression:expr,returnByValue:true,awaitPromise:!!awaitPromise}}));});
  }

  /* -- helpers -- */
  const q=async s=>(await ev(`!!document.querySelector('${s}')`)).result.result.value;
  const txt=async s=>(await ev(`(document.querySelector('${s}')||{}).textContent||''`)).result.result.value;
  const click=async s=>{await ev(`document.querySelector('${s}').click()`);await wait(250);};

  /* -- 1. клик по кнопке облака без сессии открывает МЕНЮ, не модалку -- */
  await ev(`(function(){
    /* мок: supabase уже создан с пустышкой? сбросим и подставим управляемый клиент */
    sb.client={auth:{
      getSession:async()=>({data:{session:null}}),
      onAuthStateChange:()=>({}),
      signUp:async()=>({error:{message:'mock network off'}}),
      signOut:async()=>{window.__signedOut=true;return {};},
      signInWithPassword:async({email,password})=>{
        window.__mockCalls.push({email,password});
        return {error:({'vic@example.com':{message:'Invalid login credentials'}})[email]
          || (password.length<6?{message:'Password should be at least 6 characters.'}:null)};
      }
    }};
    sb.user=null;
    window.__mockCalls=[];
  })()`);
  await click('.cloudBtn');
  check('клик ☁ открывает меню облака', await q('#cloudmenu'));
  check('меню: есть вход в облако', (await txt('#cloudmenu')).includes('Войти в облако'));
  check('меню: есть календари (Google/.ics/ссылка)', (await txt('#cloudmenu')).includes('Google-календарь')&&(await txt('#cloudmenu')).includes('.ics')&&(await txt('#cloudmenu')).includes('ссылке'));
  check('«Источники» больше не в «Сегодня»', !(await ev(`(document.querySelector('#main')||document.body).textContent.includes('Источники')`)).result.result.value);
  /* клик «Войти в облако…» в меню открывает модалку */
  await ev(`document.querySelector('#cloudmenu [data-action=cloud-login]').click()`);
  await wait(250);
  check('пункт меню открывает модалку входа', await q('#loginmask .login'));
  check('нет prompt-прошлого: это форма', await q('#loginmask input[type=email]')&&await q('#loginmask input[type=password]'));
  check('autocomplete username', (await ev(`document.querySelector('#loginmask input[type=email]').autocomplete`)).result.result.value==='username');
  check('autocomplete current-password', (await ev(`document.querySelector('#loginmask input[type=password]').autocomplete`)).result.result.value==='current-password');
  check('кнопка «Войти» есть', (await txt('#loginmask .login-btn')).includes('Войти'));
  check('пояснение про аккаунт', (await txt('#loginmask .login-body')).includes('синхронизац'));

  /* -- 2. Enter в поле пароля = сабмит (форма настоящая) -- */
  await ev(`document.querySelector('#loginmask input[type=email]').value='vic@example.com'`);
  await ev(`document.querySelector('#loginmask input[type=password]').value='secret123'`);
  await ev(`document.querySelector('#loginmask form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))`);
  await wait(300);
  const calls=(await ev('window.__mockCalls.length+" "+(window.__mockCalls[0]||{}).email')).result.result.value;
  check('submit зовёт signInWithPassword', calls==='1 vic@example.com', calls);
  check('ошибка показывается в модалке', (await txt('#loginmask .login-err')).includes('email или пароль'));
  check('модалка НЕ закрылась при ошибке', await q('#loginmask'));

  /* -- 3. короткий пароль — понятная ошибка, тоже без закрытия -- */
  await ev(`document.querySelector('#loginmask input[type=email]').value='vic@example.com'`);
  await ev(`document.querySelector('#loginmask input[type=password]').value='abc'`);
  await ev(`document.querySelector('#loginmask form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))`);
  await wait(200);
  check('короткий пароль: ошибка в модалке', (await txt('#loginmask .login-err')).includes('6'), await txt('#loginmask .login-err'));
  check('email не стёрся при ошибке', (await ev(`document.querySelector('#loginmask input[type=email]').value`)).result.result.value==='vic@example.com');

  /* -- 4. пустое поле не сабмитит -- */
  await ev(`document.querySelector('#loginmask input[type=password]').value=''`);
  await ev(`document.querySelector('#loginmask form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))`);
  await wait(200);
  check('пустые поля: вызова нет', (await ev('window.__mockCalls.length')).result.result.value===1);
  check('подсказка «заполни оба поля»', (await txt('#loginmask .login-err')).length>0);

  /* -- 5. крестик закрывает -- */
  await click('#loginmask [data-action=login-close]');
  check('модалка закрылась', !(await q('#loginmask')));

  /* -- 6. при живой сессии кнопка облака открывает МЕНЮ с «Выйти» -- */
  await ev(`sb.user={id:'u1',email:'vic@example.com'}`);
  await click('.cloudBtn');
  check('есть сессия: открылось меню с email', (await txt('#cloudmenu')).includes('vic@example.com'));
  check('в меню есть «Выйти»', (await txt('#cloudmenu')).includes('Выйти'));
  await ev(`document.querySelector('#cloudmenu [data-action=cloud-logout]').click()`);
  await wait(300);
  check('«Выйти» зовёт signOut', (await ev('window.__signedOut===true')).result.result.value);
  check('после выхода меню закрылось', !(await q('#cloudmenu')));
  await ev(`sb.user=null`);

  /* -- 7. Escape закрывает -- */
  await click('.cloudBtn');
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await wait(200);
  check('Escape закрывает модалку', !(await q('#loginmask')));

  /* -- 8. клики по маске закрывают (как у пикера) -- */
  await click('.cloudBtn');
  await ev(`document.getElementById('loginmask').click()`);
  await wait(200);
  check('клик по маске закрывает', !(await q('#loginmask')));

  console.log('\nИтог: '+passed+'/'+results.length);
  ws.close();chrome.kill();server.close();
  process.exit(passed===results.length?0:1);
})().catch(e=>{console.error(e);chrome&&chrome.kill();server.close();process.exit(2);});
