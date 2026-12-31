const STREETS = [
    'вул. Центральна',
    'вул. Захисників України',
    'вул. Передова',
    'вул. Калинівка',
    'вул. Набережна',
];

// Keep house 1 for both providers and choose a different street on each retry.
function randomAddresses(count, random = Math.random) {
    const pool = STREETS.map(street => ({ street, house: '1' }));
    if (count > pool.length) throw new RangeError('Not enough distinct streets');
    return Array.from({ length: count }, () => pool.splice(Math.floor(random() * pool.length), 1)[0]);
}

if (require.main === module) {
    for (const { street, house } of randomAddresses(3)) console.log(`${street}\t${house}`);
}

module.exports = { randomAddresses };
