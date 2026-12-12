import { combine, type DialectPack } from './types';

const WANT = ['i want to', 'id like to', 'i would like to', 'want to', 'ready to', 'i need to'];
const ACT = ['order*', 'buy', 'book', 'purchase', 'subscribe', 'place a', 'try the'];
const NEED = ['i need', 'i want', 'need', 'want'];
const COUNT = ['one', 'two', 'three', 'four', 'five', 'a few', 'a couple'];
/** A count is an order only next to what is counted ("two weeks" is not). */
const ITEM = ['pieces', 'of these', 'of those', 'of them', 'of this', 'units', 'items', 'more', 'like the one', 'like this'];

/** English. */
export const ENGLISH_PACK: DialectPack = {
  dialect: 'en',
  phrases: {
    purchase_intent: [
      ...combine(WANT, ACT),
      ...combine(NEED, combine(COUNT, ITEM)),
      'i want three', 'i want the', 'ill take', 'need it', 'i need one', 'sign me up',
      'put me down', 'confirm my order', 'go ahead', 'same order', 'add one more', 'reserve', 'book it',
      'lets book', 'payment link', 'send me the invoice', 'account number', 'checkout', 'its a deal', 'works for me',
      'pay online', 'pay cash', 'order now', 'set up an order', 'ill go with it', 'go with this', 'go with that one', 'hold it', 'hold one', 'deposit',
      'ill transfer', 'get a spot'
    ],
    price_inquiry: ['how much', 'price*', 'pricing', 'cost', 'quote', 'discount', 'installments', 'the total'],
    urgency: ['today', 'asap', 'urgent', 'right now', 'before thursday', 'tomorrow'],
    evaluation: [
      'available', 'in stock', 'in black', 'difference between', 'arrive', 'delivery', 'deliver', 'shipping',
      'pick it up', 'payment methods', 'accept credit cards', 'size*', 'what are the steps', 'a slot', 'ship',
      'payment', 'catalog*', 'still around', 'like the one'
    ],
    assurance: ['warranty', 'guarantee', 'return it', 'authentic', 'original'],
    soft_exit: [
      'take your time', 'dont want', 'dont need', 'never mind', 'not convinced', 'changed my mind', 'not needed',
      'just looking', 'wont continue', 'doesnt work*', 'no thanks', 'not interested', 'not sure', 'not for me',
      'isnt for me', 'cant go on', 'wont help', 'dont need'
    ],
    deferral: [
      'think about it', 'get back to you', 'maybe later', 'later on', 'ill reach out', 'another time', 'next month', 'im busy', 'busy these days', 'busy right now',
      'postpone', 'let me think', 'ill see', 'let you know', 'not the right time', 'cant right now',
      'days to think', 'after eid', 'after the holidays', 'if i need', 'ping you'
    ],
    price_objection: ['expensive', 'over my budget', 'cant afford', 'higher than the market', 'pricey', 'short on money',
      'no money'],
    complaint: [
      'terrible', 'worst', 'week late', 'delays', 'no one responds', 'nobody answering', 'nobody replied',
      'no reply', 'no response', 'broken', 'fed up', 'disappointed', 'incomplete', 'third time', 'didnt like',
      'expected better', 'kept me waiting', 'doesnt look like', 'frustrat*', 'problem*', 'upset', 'annoyed'
    ],
    trust_concern: ['scam', 'fraud', 'not legit'],
    cancellation: ['cancel*', 'refund', 'money back', 'never dealing', 'stop messaging', 'remove my number', 'unsubscribe'],
    competitor: [
      'cheaper elsewhere', 'other shops', 'other offers', 'competitor', 'someone else', 'another company', 'another shop',
      'another store', 'go with another'
    ]
  }
};
