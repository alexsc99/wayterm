import presets from './commandPresets.json';

/**
 * Ready-made commands for several servers, the same as in the Android app. They only show something and change nothing.
 * What not every system has ends with a word about it instead of an error.
 */
export const COMMAND_PRESETS: readonly { id: string; title: string; command: string }[] = presets;
