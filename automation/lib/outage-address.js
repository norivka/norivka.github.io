const STREETS = [
    'вул. Центральна',
    'вул. Захисників України',
    'вул. Передова',
    'вул. Калинівка',
    'вул. Набережна',
];

// Sample without replacement so a retry cannot repeat an earlier pair.
function randomAddresses(count, random = Math.random) {
    const pool = STREETS.flatMap(street =>
        Array.from({ length: 30 }, (_, i) => ({ street, house: String(i + 1) })));
    if (count > pool.length) throw new RangeError('Not enough distinct addresses');
    return Array.from({ length: count }, () => pool.splice(Math.floor(random() * pool.length), 1)[0]);
}

if (require.main === module) {
    for (const { street, house } of randomAddresses(3)) console.log(`${street}\t${house}`);
}

module.exports = { randomAddresses };
