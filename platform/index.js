// The one sanctioned process.platform branch in the codebase (see CLAUDE.md
// "Core architectural rule"). Everything else imports this module and calls
// the adapter interface — never process.platform directly.
function loadAdapter() {
  switch (process.platform) {
    case 'win32':
      return require('./windows');
    case 'linux':
      return require('./linux');
    case 'darwin':
      return require('./mac');
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}

module.exports = loadAdapter();
