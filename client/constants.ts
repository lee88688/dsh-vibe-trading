/**
 * Client-half identifiers shared by the shell UI and the backtest chart.
 *
 * `PLUGIN_ID` is the platform style-ownership key (the package name), while
 * `CONFIG_ENTRY_ID` is the host Loader row id used by the settings form.
 */
export const PLUGIN_ID = '@monsterlee/dsh-vibe-trading'
export const PROJECTION_KEY = 'vibeTrading'
export const CONFIG_ENTRY_ID = 'dsh-vibe-trading'

/** Right-Sidebar tab type id + kind; the id is also the body/title slot key. */
export const TAB_ID = '@monsterlee/dsh-vibe-trading/backtest'
export const TAB_KIND = 'vibe-trading-backtest'
