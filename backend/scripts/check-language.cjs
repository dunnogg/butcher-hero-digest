const { accept, reject } = require('../../examples/language-check.json');
const { isRussianText } = require('../dist/integrations/language');

const falseRejections = accept.filter(text => !isRussianText(text));
const falseAcceptances = reject.filter(text => isRussianText(text));
const total = accept.length + reject.length;
const correct = total - falseRejections.length - falseAcceptances.length;

console.log(`Правильно классифицировано ${correct} из ${total} строк.`);
for (const text of falseRejections) console.log(`Следовало принять ${JSON.stringify(text)}`);
for (const text of falseAcceptances) console.log(`Следовало отклонить ${JSON.stringify(text)}`);
