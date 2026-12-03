import { expect, it } from 'vitest';
import { loginDestination } from './loginDestination';

it('preserves safe destinations and rejects external or unauthorized admin destinations',()=>{
  expect(loginDestination({isSubscribed:true},'/predictor?scope=first')).toBe('/predictor?scope=first');
  expect(loginDestination({isSubscribed:true},'//example.com')).toBe('/predictor');
  expect(loginDestination({isSubscribed:true},'/admin')).toBe('/predictor');
});

it('sends every subscriber to the AI Predictor and non-subscribers to checkout',()=>{
  expect(loginDestination({isSubscribed:true,hasMasterPass:true})).toBe('/predictor');
  expect(loginDestination({isSubscribed:true})).toBe('/predictor');
  expect(loginDestination({isAdmin:true,isSubscribed:true})).toBe('/admin');
  expect(loginDestination({isSubscribed:false})).toBe('/checkout');
  expect(loginDestination({isSubscribed:true},'/predictor')).toBe('/predictor');
});
