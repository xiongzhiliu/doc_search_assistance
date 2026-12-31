import 'katex/dist/katex.min.css';
import './styles/main.css';
import { LibraryManager } from './app/libraryManager';
import { UiController } from './app/uiController';

const appEl = document.getElementById('app');
if (appEl) {
  const library = new LibraryManager();
  const ui = new UiController(library);
  void ui.mount(appEl);
}
