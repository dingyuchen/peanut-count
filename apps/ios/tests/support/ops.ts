import { createOp, posting, transaction, type Op } from '../../src/ops.ts';

export const coffee = (date = '2026-11-02', amount = '4.50', payee = 'Blue Bottle', flag: '*' | '!' = '*'): Op => createOp(transaction({
  date, payee, narration: 'Coffee', flag,
  postings: [posting('Assets:Cash', `-${amount}`, 'SGD'), posting('Expenses:Coffee', amount, 'SGD')],
}));
