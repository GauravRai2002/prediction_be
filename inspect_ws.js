// Quick diagnostic: log raw Polymarket WS messages for one snapshot then exit
const WebSocket = require('ws');
const ws = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market');
ws.on('open', () => {
    ws.send(JSON.stringify({
        type: 'subscribe',
        channel: 'market',
        assets_ids: ['35165603539035270209469650915267170915291414186795231160733227083640059691764']
    }));
});
ws.on('message', data => {
    const msgs = JSON.parse(data.toString());
    const events = Array.isArray(msgs) ? msgs : [msgs];
    for (const e of events) {
        console.log('event_type:', e.event_type);
        if (e.event_type === 'book') {
            console.log('bids[0]:', JSON.stringify(e.bids?.[0]));
            console.log('asks[0]:', JSON.stringify(e.asks?.[0]));
            process.exit(0);
        }
    }
});
ws.on('error', e => console.error(e.message));
setTimeout(() => process.exit(1), 10000);
