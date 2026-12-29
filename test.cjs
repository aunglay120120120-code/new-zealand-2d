const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const worker = fs.readFileSync('src/index.js', 'utf8');
const admin = fs.readFileSync('public/admin.js', 'utf8');
const html = fs.readFileSync('public/admin.html', 'utf8');
const app = fs.readFileSync('public/app.js', 'utf8');
const css = fs.readFileSync('public/owl.css', 'utf8');
const config = fs.readFileSync('wrangler.jsonc', 'utf8');
for (const route of ['/api/market','/api/state','/api/admin/market-control','/api/admin/login','/api/admin/result','/api/admin/status']) assert.ok(worker.includes(route), `missing route ${route}`);
for (const feature of ['toggleMarketControl','Open Live Now','Return to Auto Schedule','loadSystemStatus']) assert.ok(admin.includes(feature), `missing admin feature ${feature}`);
assert.ok(html.includes('marketControlBtn'), 'missing manual market control button');
assert.ok(worker.includes('const RESULT_HOLD_SECONDS = 180'), 'result freeze should be 3 minutes');
assert.ok(worker.includes("minuteOfDay >= (15 * 60 + 30)"), 'market should auto-open at 03:30 PM Myanmar time');
assert.ok(worker.includes('Night Owl 2D UPDATE : 03:30 PM'), 'closed message missing');
assert.ok(worker.includes('CREATE TABLE IF NOT EXISTS app_market_control'), 'market control setting must persist in D1');
assert.ok(worker.includes('https://tartay2d.com/api/market'), 'real live API source missing');
assert.ok(config.includes('81f35407-dd1a-4e03-8f42-69b857cc4e7d'), 'existing D1 ID changed');
assert.ok(css.includes('mahaJordanNormalBlink') && css.includes('3500ms ease-in-out 3'), 'three-cycle reference blink missing');
assert.ok(app.includes('g("dayPeriod").toUpperCase()'), 'AM/PM should be uppercase');
assert.ok(app.includes('setInterval(()=>{if(state&&!state.marketWindow?.closed&&updated)'), 'updated clock should tick every second');

function runApp(payload) {
  const makeRoom = () => {
    const result = {textContent:'--'};
    const market = [{textContent:'--',classList:{add(){},remove(){}}},{textContent:'--',classList:{add(){},remove(){}}}];
    const classes = new Set();
    return {result,market,classList:{toggle:(n,on)=>on?classes.add(n):classes.delete(n),remove:(...ns)=>ns.forEach(n=>classes.delete(n))},querySelector:s=>s==='.result'?result:null,querySelectorAll:s=>s==='.market b'?market:[]};
  };
  const rooms=Array.from({length:8},makeRoom);
  const hero={textContent:'--',classList:{add(){},remove(){}}};
  const updated={textContent:'',classList:{toggle(){},remove(){},add(){}}};
  const status={style:{}};
  const documentMock={visibilityState:'visible',querySelectorAll:s=>s==='#rounds .room'?rooms:[],getElementById:id=>({twoD:hero,updatedText:updated,status,menu:{addEventListener(){}}}[id]||null),addEventListener(){}};
  const context={document:documentMock,window:{addEventListener(){}},fetch:async()=>({ok:true,json:async()=>payload}),performance:{now:()=>1},Intl,Date,Map,Set,String,Number,Array,Math,console,setInterval:()=>0,setTimeout:()=>1,clearTimeout(){}};
  vm.runInNewContext(app,context);
  return new Promise(resolve=>setImmediate(()=>resolve({rooms,hero,updated})));
}
(async()=>{
  const open=await runApp({success:true,serverNow:Date.now(),myanmarNow:{hour:17,minute:0,second:5},market:{ok:true,set:'1423.67',value:'58324.91'},marketWindow:{open:true,closed:false,midnight_hold:false},results:[]});
  assert.equal(open.hero.textContent,'74');
  assert.equal(open.rooms[0].market[0].textContent,'1423.67','only current round should show live SET');
  assert.equal(open.rooms[0].market[1].textContent,'58324.91','only current round should show live VALUE');
  for(let i=1;i<8;i++){assert.equal(open.rooms[i].result.textContent,'--');assert.equal(open.rooms[i].market[0].textContent,'--');assert.equal(open.rooms[i].market[1].textContent,'--');}
  const frozen=await runApp({success:true,serverNow:Date.now(),myanmarNow:{hour:17,minute:1,second:0},market:{ok:true,set:'1423.67',value:'58324.91'},marketWindow:{open:true,closed:false,midnight_hold:false},resultHold:{active:true,round_time:'05:00 PM',result_2d:'12'},results:[{round_time:'05:00 PM',result_2d:'12',set_value:'1111.11',value_value:'22222.22'}]});
  assert.equal(frozen.hero.textContent,'12','top Live 2D should freeze during official result hold');
  assert.equal(frozen.rooms[0].result.textContent,'12');
  assert.equal(frozen.rooms[0].market[0].textContent,'1111.11');
  assert.equal(frozen.rooms[0].market[1].textContent,'22222.22');
  const closed=await runApp({success:true,serverNow:Date.now(),myanmarNow:{hour:2,minute:0,second:0},market:{ok:false,set:'--',value:'--'},marketWindow:{open:false,closed:true,midnight_hold:false,message:'Night Owl 2D UPDATE : 03:30 PM'},results:[]});
  assert.equal(closed.hero.textContent,'--');
  assert.equal(closed.updated.textContent,'Night Owl 2D UPDATE : 03:30 PM');
  for(const room of closed.rooms){assert.equal(room.result.textContent,'--');assert.equal(room.market[0].textContent,'--');assert.equal(room.market[1].textContent,'--');}
  const midnight=await runApp({success:true,serverNow:Date.now(),myanmarNow:{hour:0,minute:30,second:0},market:{ok:true,set:'1423.67',value:'58324.91',frozen:true},marketWindow:{open:false,closed:true,midnight_hold:true,message:'Night Owl 2D UPDATE : 03:30 PM'},results:[{round_time:'12:00 AM',result_2d:'74',set_value:'1423.67',value_value:'58324.91'}]});
  assert.equal(midnight.rooms[7].result.textContent,'74');
  assert.equal(midnight.rooms[0].result.textContent,'--');
  assert.equal(midnight.hero.textContent,'74');
  console.log('PASS: admin manual control, 03:30 PM auto-open, 3-minute official freeze, active-round-only SET/VALUE, 12 AM freeze and daily closure');
})().catch(e=>{console.error(e);process.exitCode=1});
