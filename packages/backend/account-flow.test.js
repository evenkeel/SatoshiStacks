'use strict';
process.env.SATOSHISTACKS_DB_PATH=':memory:';
process.env.ADMIN_TOKEN='account-flow-test-only';
process.env.REALMONEY_ENABLED='false';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {Server}=require('socket.io');
const {io:connect}=require('socket.io-client');
const db=require('./database');
const config=require('./config');
const {setup}=require('./socket-handlers');
const {createPayments}=require('./services/payments');
const nostr=require('./services/nostr');
function next(socket,event) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{socket.off(event,receive); reject(new Error(`Timed out waiting for ${event}`));},3000);
    function receive(value) {clearTimeout(timer);resolve(value);}
    socket.once(event,receive);
  });
}
async function request(socket,event,payload,response) {
  const pending=next(socket,response); socket.emit(event,payload); return pending;
}
test('authenticated account flow separates deposits, table stacks and withdrawals across reconnects', async () => {
  const original=config.isRealMoney; config.isRealMoney=()=>true;
  nostr.scheduleLiveActivityUpdate=()=>{};
  const server=http.createServer(); const io=new Server(server);
  const games=new Map(), users=new Map(), sockets=new Map(), observers=new Map();
  const clients=[]; let payments, walletAvailable=true;
  const handlers=setup(io,games,users,sockets,observers,()=>{},new Map(),()=>walletAvailable ? payments : null,()=>payments);
  let invoiceCount=0;
  const lnd={
    async createInvoice({amountSats,secret}) {invoiceCount++;const paymentHash=require('node:crypto').createHash('sha256').update(Buffer.from(secret,'hex')).digest('hex');return {bolt11:`mock:${amountSats}:${paymentHash}`,paymentHash};},
    async getSpendableSats(){return 1000000;},
    async decodeInvoice(invoice) {const [,amount,paymentHash]=invoice.split(':');return {amountSats:Number(amount),paymentHash,destination:'peer'};},
    async sendPayment() {return {status:'SUCCEEDED'};},
  };
  payments=createPayments({db,lnd,config,getGame:id=>games.get(id),onDeposit:handlers.accountDepositConfirmed});
  const user='a'.repeat(64), other='b'.repeat(64);
  for (const [id,token] of [[user,'alice-session'],[other,'bob-session']]) {
    db.upsertNostrPlayer(id,'npub-test','Player',null);
    db.setSessionToken(id,token,Math.floor(Date.now()/1000)+3600);
  }
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const origin=`http://127.0.0.1:${server.address().port}`;
    async function client(options = {}) {const s=connect(origin,{transports:['websocket'],forceNew:true,...options});clients.push(s);await next(s,'connect');return s;}
    let alice=await client({extraHeaders:{'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'}}); const bob=await client();
    const args={tableId:'station100',sessionToken:'alice-session'};
    for (const tableId of ['__proto__','constructor','pond','table-1']) {
      const error=await request(bob,'observe-table',{tableId},'error');
      assert.match(error.message,/Invalid table/);
      assert.equal(games.has(tableId),false);
    }
    await request(alice,'observe-table',args,'observer-joined');
    const unauthorized=await request(bob,'account-deposit-request',{tableId:'station100',npub:user,amountSats:10000},'auth-error');
    assert.match(unauthorized.message,/Sign in/);
    // Account management works before the node is enabled, but no money can move.
    config.isRealMoney=()=>false;
    const preNode=await request(alice,'wallet-state-request',args,'wallet-state');
    assert.equal(preNode.lightningStatus,'disabled');
    assert.equal(preNode.availableSats,0);
    assert.equal(preNode.depositsEnabled,false);
    assert.equal(preNode.withdrawalsEnabled,false);
    for (const event of ['account-deposit-request','cashout-request']) {
      const disabled=await request(alice,event,{...args,amountSats:20000,bolt11:'mock:1:disabled'},'error');
      assert.match(disabled.message,/demo mode/);
    }
    assert.equal(invoiceCount,0);
    assert.equal(db.getAccountBalance(user),0);
    config.isRealMoney=()=>true;
    const invoice=await request(alice,'account-deposit-request',{...args,amountSats:20000},'buyin-invoice');
    payments.creditDeposit(invoice.paymentHash,20000);
    const state=await request(alice,'wallet-state-request',args,'wallet-state');
    assert.equal(state.availableSats,20000);assert.equal(state.seated,false);
    await request(alice,'buyin-request',{...args,amountSats:10000},'account-buyin-confirmed');
    assert.equal(db.getAccountBalance(user),10000);assert.equal(games.get('station100').players[0].stack,10000);
    // Explicit watch-only connections cannot reclaim a seat or spend a balance.
    for (const options of [
      {auth:{watchOnly:true}},
    ]) {
      const phone=await client(options);
      await request(phone,'observe-table',{...args,resumeSeat:true},'observer-joined');
      await request(phone,'observer-authenticate',{sessionToken:args.sessionToken},'observer-authenticated');
      assert.equal(sockets.has(phone.id),false);
      assert.equal(users.get(user),alice.id);
      assert.equal(observers.get(phone.id).userId,user);
      for (const event of ['join-table','join-waitlist','waitlist-accept','buyin-request','action','sit-back-in','sit-out','rebuy']) {
        const error=await request(phone,event,{...args,buyIn:5000,amountSats:5000,action:'fold'},'error');
        assert.match(error.message,/watch-only/);
      }
      assert.equal(db.getAccountBalance(user),10000);
      assert.equal(games.get('station100').players[0].stack,10000);
      assert.equal(users.get(user),alice.id);
      phone.disconnect();
    }
    // Phone headers allow authenticated seat restoration without another debit.
    for (const extraHeaders of [
      {'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'},
      {'User-Agent':'Mozilla/5.0 (Linux; Android 15)', 'Sec-CH-UA-Mobile':'?1'},
    ]) {
      const phone=await client({extraHeaders});
      await request(phone,'observe-table',{...args,resumeSeat:true},'seat-assigned');
      assert.equal(sockets.get(phone.id).userId,user);
      assert.equal(users.get(user),phone.id);
      assert.equal(db.getAccountBalance(user),10000);
      assert.equal(games.get('station100').players[0].stack,10000);
      phone.disconnect();
    }
    // A second tab repeats a buy-in after a lost response: no second debit.
    await request(bob,'buyin-request',{...args,amountSats:10000},'account-buyin-confirmed');
    assert.equal(db.getAccountBalance(user),10000);
    await request(bob,'observe-table',{tableId:'station100'},'auth-error');
    await request(bob,'wallet-state-request',{tableId:'station100',sessionToken:'bob-session'},'auth-error');
    assert.equal(sockets.get(bob.id).userId,user);
    const activeGame=games.get('station100');
    activeGame.handInProgress=true; activeGame.phase='preflop'; activeGame.players[0].participatedThisHand=true;
    for (let attempt=0;attempt<2;attempt++) {
      const error=await request(bob,'table-cashout-request',args,'error');
      assert.match(error.message,/active hand/);
      assert.equal(activeGame.players[0].sittingOutNextHand,true);
    }
    activeGame.handInProgress=false; activeGame.phase='idle'; activeGame.players[0].participatedThisHand=false;
    const payment=await request(bob,'cashout-request',{...args,bolt11:'mock:3000:partial'},'cashout-result');
    assert.equal(payment.status,'succeeded'); assert.equal(games.get('station100').players[0].stack,10000);
    assert.equal(db.getAccountBalance(user),7000);
    walletAvailable=false;
    const offline=await request(bob,'wallet-state-request',args,'wallet-state');
    assert.equal(offline.lightningStatus,'offline');
    assert.equal(offline.availableSats,7000);
    assert.equal(offline.canReturnStack,true);
    assert.equal(offline.withdrawalsEnabled,false);
    await request(bob,'table-cashout-request',args,'account-table-cashout');
    assert.equal(db.getAccountBalance(user),17000);assert.equal(games.get('station100').players[0],null);
    walletAvailable=true;
    alice.disconnect();alice=await client();
    const recovered=await request(alice,'wallet-state-request',args,'wallet-state');
    assert.equal(recovered.availableSats,17000);assert.ok(recovered.transfers.some(t=>t.kind==='table_cashout'));
    const isolated=await request(bob,'wallet-state-request',{tableId:'station100',sessionToken:'bob-session'},'wallet-state');
    assert.equal(isolated.availableSats,0);assert.equal(isolated.payments.length,0);assert.equal(isolated.transfers.length,0);
    // No ratholing: having just left with 10,000, a smaller buy-in is refused
    // and the account says what a return must bring back.
    const smaller=await request(alice,'buyin-request',{...args,amountSats:5000},'error');
    assert.match(smaller.message,/left this table with 10,000 less than 2 hours ago/);
    assert.equal(db.getAccountBalance(user),17000);
    assert.equal((await request(alice,'wallet-state-request',args,'wallet-state')).buyBackMinSats,10000);
    await request(alice,'buyin-request',{...args,amountSats:10000},'account-buyin-confirmed');
    assert.equal(db.getAccountBalance(user),7000);
    assert.equal(db.getTableDeparture(user,'station100'),null);
    const game=games.get('station100');
    game.startSitOutKickTimer(user,1);
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(sockets.has(alice.id),false);
    assert.equal(users.has(user),false);
    assert.equal(observers.get(alice.id).userId,user);
    assert.equal(db.getAccountBalance(user),17000);
    db.revokeSession('alice-session');
    await request(alice,'chat-message',{text:'stale authenticated chat'},'auth-error');
    await request(alice,'table-cashout-request',args,'auth-error');
  } finally {
    for (const client of clients) client.disconnect();
    for (const game of games.values()) {clearTimeout(game.handStartTimeout);game.clearActionTimer();for (const timer of game.sitOutKickTimers.values()) clearTimeout(timer);}
    await new Promise(resolve=>io.close(resolve));
    config.isRealMoney=original;
  }
});

test('a real-money buy-in from a network that already holds a seat is refused before any sats move', async () => {
  const original=config.isRealMoney; config.isRealMoney=()=>true;
  nostr.scheduleLiveActivityUpdate=()=>{};
  const server=http.createServer(); const io=new Server(server);
  const games=new Map(), clients=[]; let payments;
  const handlers=setup(io,games,new Map(),new Map(),new Map(),()=>{},new Map(),()=>payments,()=>payments);
  const lnd={
    async createInvoice({amountSats,secret}) {const paymentHash=require('node:crypto').createHash('sha256').update(Buffer.from(secret,'hex')).digest('hex');return {bolt11:`mock:${amountSats}:${paymentHash}`,paymentHash};},
    async getSpendableSats(){return 1000000;},
    async decodeInvoice(invoice) {const [,amount,paymentHash]=invoice.split(':');return {amountSats:Number(amount),paymentHash,destination:'peer'};},
    async sendPayment() {return {status:'SUCCEEDED'};},
  };
  payments=createPayments({db,lnd,config,getGame:id=>games.get(id),onDeposit:handlers.accountDepositConfirmed});
  const cara={id:'c'.repeat(64),sessionToken:'cara-session'}, dan={id:'d'.repeat(64),sessionToken:'dan-session'};
  for (const {id,sessionToken} of [cara,dan]) {
    db.upsertNostrPlayer(id,'npub-test','Player',null);
    db.setSessionToken(id,sessionToken,Math.floor(Date.now()/1000)+3600);
  }
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const origin=`http://127.0.0.1:${server.address().port}`;
    // The proxy reports the player's address; a funded account connects from it.
    async function funded(player,address) {
      const s=connect(origin,{transports:['websocket'],forceNew:true,extraHeaders:{'x-forwarded-for':address}});clients.push(s);await next(s,'connect');
      const args={tableId:'station100',sessionToken:player.sessionToken};
      await request(s,'observe-table',args,'observer-joined');
      if (!db.getAccountBalance(player.id)) {
        const invoice=await request(s,'account-deposit-request',{...args,amountSats:20000},'buyin-invoice');
        payments.creditDeposit(invoice.paymentHash,20000);
      }
      return {socket:s,buyIn:response=>request(s,'buyin-request',{...args,amountSats:10000},response)};
    }
    const seated=player=>games.get('station100').players.some(p=>p?.userId===player.id);
    await (await funded(cara,'198.51.100.20')).buyIn('account-buyin-confirmed');
    const refusal=await (await funded(dan,'198.51.100.20')).buyIn('error');
    assert.match(refusal.message,/Only one seat per network/);
    assert.equal(seated(dan),false);
    assert.equal(db.getAccountBalance(dan.id),20000,'nothing was debited');
    // The same account from its own network is seated and charged once.
    await (await funded(dan,'198.51.100.21')).buyIn('account-buyin-confirmed');
    assert.equal(seated(dan),true);
    assert.equal(db.getAccountBalance(dan.id),10000);
  } finally {
    for (const client of clients) client.disconnect();
    for (const game of games.values()) {clearTimeout(game.handStartTimeout);game.clearActionTimer();for (const timer of game.sitOutKickTimers.values()) clearTimeout(timer);}
    await new Promise(resolve=>io.close(resolve));
    config.isRealMoney=original;
  }
});

test('a seated player adds chips from the account: at once between hands, and when the hand ends if in one', async () => {
  const original=config.isRealMoney; config.isRealMoney=()=>true;
  nostr.scheduleLiveActivityUpdate=()=>{};
  const server=http.createServer(); const io=new Server(server);
  const games=new Map(), clients=[]; let payments;
  const handlers=setup(io,games,new Map(),new Map(),new Map(),()=>{},new Map(),()=>payments,()=>payments);
  const lnd={
    async createInvoice({amountSats,secret}) {const paymentHash=require('node:crypto').createHash('sha256').update(Buffer.from(secret,'hex')).digest('hex');return {bolt11:`mock:${amountSats}:${paymentHash}`,paymentHash};},
    async getSpendableSats(){return 1000000;},
    async decodeInvoice(invoice) {const [,amount,paymentHash]=invoice.split(':');return {amountSats:Number(amount),paymentHash,destination:'peer'};},
    async sendPayment() {return {status:'SUCCEEDED'};},
  };
  payments=createPayments({db,lnd,config,getGame:id=>games.get(id),onDeposit:handlers.accountDepositConfirmed});
  const erin={id:'e'.repeat(64),sessionToken:'erin-session'}, finn={id:'f'.repeat(64),sessionToken:'finn-session'};
  for (const {id,sessionToken} of [erin,finn]) {
    db.upsertNostrPlayer(id,'npub-test','Player',null);
    db.setSessionToken(id,sessionToken,Math.floor(Date.now()/1000)+3600);
  }
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const origin=`http://127.0.0.1:${server.address().port}`;
    async function seat(player,address) {
      const s=connect(origin,{transports:['websocket'],forceNew:true,extraHeaders:{'x-forwarded-for':address}});clients.push(s);await next(s,'connect');
      const args={tableId:'station100',sessionToken:player.sessionToken};
      await request(s,'observe-table',args,'observer-joined');
      const invoice=await request(s,'account-deposit-request',{...args,amountSats:20000},'buyin-invoice');
      payments.creditDeposit(invoice.paymentHash,20000);
      await request(s,'buyin-request',{...args,amountSats:6000},'account-buyin-confirmed');
      return {socket:s,topUp:targetStack=>request(s,'topup-request',{...args,targetStack},'account-topup-result')};
    }
    const a=await seat(erin,'198.51.100.30');
    const game=games.get('station100');
    const stop=()=>{clearTimeout(game.handStartTimeout);game.handStartTimeout=null;};
    const stackOf=player=>game.players.find(p=>p?.userId===player.id).stack;
    // Alone at the table, between hands: the chips arrive at once.
    assert.deepEqual(await a.topUp(8000),{tableId:'station100',status:'added',amountSats:2000,stack:8000});
    assert.equal(stackOf(erin),8000);
    assert.equal(db.getAccountBalance(erin.id),12000);
    // Past the table maximum, or no more than is already there: refused, nothing moves.
    assert.match((await a.topUp(10001)).error,/buy-in limits/);
    assert.match((await a.topUp(8000)).error,/Choose more/);
    assert.equal(db.getAccountBalance(erin.id),12000);
    // Someone who is not seated cannot add chips to anything.
    const watcher=connect(origin,{transports:['websocket'],forceNew:true,extraHeaders:{'x-forwarded-for':'198.51.100.32'}});clients.push(watcher);await next(watcher,'connect');
    await request(watcher,'observe-table',{tableId:'station100',sessionToken:finn.sessionToken},'observer-joined');
    assert.match((await request(watcher,'topup-request',{tableId:'station100',sessionToken:erin.sessionToken,targetStack:10000},'account-topup-result')).error,/Take a seat/);
    watcher.disconnect();

    const b=await seat(finn,'198.51.100.31');
    stop();
    game.startNewHand();
    // In the hand: the request waits, and nothing is debited yet.
    assert.deepEqual(await b.topUp(10000),{tableId:'station100',status:'pending',targetStack:10000});
    assert.equal(db.getAccountBalance(finn.id),14000);
    const settled=next(b.socket,'account-topup-result');
    let guard=0;
    while (game.handInProgress && guard++<20) {
      const p=game.players[game.currentPlayerIndex];
      if (p.userId===finn.id) assert.ok(game.processAction(finn.id,'fold').valid);
      else if (!game.processAction(p.userId,'check').valid) assert.ok(game.processAction(p.userId,'call').valid);
    }
    stop();
    // The hand is over: he is brought up to the total he asked for, and told so.
    const result=await settled;
    assert.equal(result.status,'added');
    assert.equal(result.stack,10000);
    assert.ok(result.amountSats>4000,'the blind he lost is made up as well');
    assert.equal(stackOf(finn),10000);
    assert.equal(db.getAccountBalance(finn.id),14000-result.amountSats);
    assert.equal(result.userId,undefined);
  } finally {
    for (const client of clients) client.disconnect();
    for (const game of games.values()) {clearTimeout(game.handStartTimeout);game.clearActionTimer();for (const timer of game.sitOutKickTimers.values()) clearTimeout(timer);}
    await new Promise(resolve=>io.close(resolve));
    config.isRealMoney=original;
  }
});
