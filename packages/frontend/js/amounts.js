(function(root) {
  'use strict';
  // Two currencies, never mixed: bitcoin counted in sats (the original table)
  // and Scruple counted in grains (100,000,000 grains = 1 XSL).
  const units = {
    sats:   { symbol: '₿',  name: 'bitcoin', unit: 'sats',   show: text => `₿ ${text}` },
    grains: { symbol: 'gr', name: 'Scruple', unit: 'grains', show: text => `${text} gr` },
  };
  let current = 'sats';
  const pick = currency => units[currency] || units[current];
  // Presentation only: numeric input values and server payloads stay numbers.
  function format(value, currency) {
    const amount = Number(value || 0);
    return pick(currency).show(Number.isFinite(amount) ? amount.toLocaleString('en-US') : '0');
  }
  // Grains as whole coins, for people who think in XSL: 150000 -> "0.0015 XSL".
  function coins(grains) {
    const amount = Math.max(0, Math.trunc(Number(grains) || 0));
    const whole = Math.floor(amount / 100000000), part = String(amount % 100000000).padStart(8, '0').replace(/0+$/, '');
    return `${whole.toLocaleString('en-US')}${part ? '.' + part : ''} XSL`;
  }
  const api = {
    symbol: units.sats.symbol, format, coins,
    // The page's table currency. Called once, before anything is drawn.
    use(currency) { current = units[currency] ? currency : 'sats'; api.symbol = units[current].symbol; return current; },
    currency: () => current,
    name: currency => pick(currency).name,
    unit: currency => pick(currency).unit,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StacksAmounts = api;
})(typeof window === 'object' ? window : globalThis);
