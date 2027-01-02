// The "application" of the run: src/total.js of a throwaway repository.
exports.cartTotal = (cart) => cart.items.reduce((sum, item) => sum + item.price.amount, 0);
exports.fail = (name, message) => {
  const error = new Error(message);
  error.name = name;
  throw error;
};
