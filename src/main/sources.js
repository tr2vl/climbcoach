// What a live recording can capture: game windows, other windows and whole screens (no Electron here, so it's
// testable). Port of the Mac picker's "show hidden windows" idea for Windows, where a fullscreen game drops out.
import { execFile } from 'node:child_process';

const GAME = /overwatch|geforce ?now/i;

/**
 * The game's processes that have a window (Overwatch, GeForce NOW), found with Windows PowerShell. Windows leaves
 * a game window out of the list other apps may record when it's minimised (a fullscreen game minimises while you're
 * in ClimbCoach) or when the game runs as administrator; this tells ClimbCoach the game is running anyway.
 */
export function runningGames({ run = execFile, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve([]);
  const script = "Get-Process -Name Overwatch,GeForceNOW -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | "
    + "ForEach-Object { '{0}|{1}' -f $_.ProcessName, $_.MainWindowTitle }";
  return new Promise((resolve) => {
    run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000 }, (error, stdout) => {
      resolve(error ? [] : parseRunningGames(String(stdout)));
    });
  });
}

/** Lines of "ProcessName|Window title" from runningGames. */
export function parseRunningGames(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [process, ...title] = line.split('|');
    return { process, title: title.join('|').trim() || process };
  });
}

/**
 * What the picker shows: game windows first, other windows, then each whole screen. When the game runs but Windows
 * doesn't list its window, the screens come first: recording the whole screen works with fullscreen games.
 */
export function pickList(sources, games = []) {
  const windows = sources.filter((s) => s.id.startsWith('window:') && s.name && !/ClimbCoach/i.test(s.name))
    .map((s) => ({ ...s, kind: 'window', isGame: GAME.test(s.name) }))
    .sort((a, b) => Number(b.isGame) - Number(a.isGame));
  const screens = sources.filter((s) => s.id.startsWith('screen:'))
    .map((s, index, all) => ({ ...s, kind: 'screen', isGame: false, name: all.length > 1 ? `Whole screen ${index + 1}` : 'Whole screen' }));
  const hiddenGame = games.length > 0 && !windows.some((w) => w.isGame) ? games[0].title : null;
  return { sources: hiddenGame ? [...screens, ...windows] : [...windows, ...screens], hiddenGame };
}
