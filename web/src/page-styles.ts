// Every page's stylesheet, at the start and in this order. Pages load on
// demand (pages/lazy-pages.ts), but their rules are not private: the sheet
// and the shell use classes board.css defines, and some rules win only by
// coming later. Left to the page scripts, a stylesheet would arrive with
// its page, and the order would depend on which page was opened first.
// All of it is 19 KB compressed.
import './pages/groups.css';
import './board/threads.css';
import './board/context-menu.css';
import './board/file-facts.css';
import './board/board.css';
import './report/report.css';
import './pages/group.css';
import './pages/settings.css';
import './sheet/sheet.css';
import './shell/shell.css';
