/**
 * Client-half identifiers shared by the shell UI and the backtest chart.
 *
 * `PLUGIN_ID` is the platform style-ownership key (the package name), while
 * `CONFIG_ENTRY_ID` is the host Loader row id used by the settings form.
 */
export const PLUGIN_ID = '@monsterlee/dsh-vibe-trading'
export const PROJECTION_KEY = 'vibeTrading'
export const CONFIG_ENTRY_ID = 'dsh-vibe-trading'
/** Row-page config seat key: `<bundle name>#<Loader row id>` (DSH 0.3.0+). */
export const CONFIG_ROW_SLOT_KEY = `${PLUGIN_ID}#${CONFIG_ENTRY_ID}`

/** Document-relative Fetch route for the model-menu Vibe Trading switch. */
export const MODE_ROUTE_RELATIVE = 'api/vibe-trading.mode'

/** Right-Sidebar tab type id + kind; the id is also the body/title slot key. */
export const TAB_ID = '@monsterlee/dsh-vibe-trading/backtest'
export const TAB_KIND = 'vibe-trading-backtest'
