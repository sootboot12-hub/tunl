// Only for the cross-origin game URLs validated by the player. Omitting popup
// and top-navigation permissions keeps game links inside the embedded player,
// including when a user taps a link in a nested frame.
export const GAME_SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-forms';
export const GAME_ALLOW = 'fullscreen; autoplay; gamepad; accelerometer; gyroscope; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; screen-wake-lock';
