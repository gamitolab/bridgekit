// Config plugin tests run in plain Node, outside the RN/web Jest projects.
//   pnpm --filter @gamitolab/bridgekit exec jest --config plugin/jest.config.js
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/__tests__/**/*.test.js'],
  transform: {},
};
