const https = require('https');

function fetchJson(hostname, path) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname, path, method: 'GET', timeout: 12000,
            headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' }
        }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve(JSON.parse(data)));
        });
        req.on('error', reject);
        req.on('timeout', () => { reject(new Error('timeout')); req.destroy(); });
        req.end();
    });
}

fetchJson('gamma-api.polymarket.com', '/markets?active=true&closed=false&limit=100&order=liquidity&ascending=false')
    .then(list => {
        const markets = Array.isArray(list) ? list : (list.data || []);
        const political = markets.filter(m =>
            /trump|vance|president|2028|democrat|republican|election|senate|congress/i.test(m.question || '')
        );
        const toShow = political.length > 0 ? political.slice(0, 8) : markets.slice(0, 5);
        toShow.forEach(m => {
            let tokens = [];
            try { tokens = JSON.parse(m.clobTokenIds || '[]'); } catch (e) { }
            console.log('Q:', (m.question || '').slice(0, 80));
            console.log('  YES tokenId:', tokens[0]);
            console.log('  ends:', (m.endDate || '').slice(0, 10), '| liquidity:', parseFloat(m.liquidity || 0).toFixed(0));
        });
    })
    .catch(e => console.error('Error:', e.message));
