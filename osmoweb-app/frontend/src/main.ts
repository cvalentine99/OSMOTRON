import { createApp } from 'vue';
import '@/styles/obsidian.css';
import App from './App.vue';

// Lock Obsidian Instrument Panel dark theme tokens
document.documentElement.classList.add('dark');
document.documentElement.setAttribute('data-theme', 'dark');

const app = createApp(App);
app.mount('#app');

// Defer service worker updates instead of silently reloading mid-acquisition or mid-command.
if ('serviceWorker' in navigator) {
    let notified = false;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (notified) return;
        notified = true;
        (window as Window & { __osmotronSwUpdatePending?: boolean }).__osmotronSwUpdatePending = true;
        window.dispatchEvent(new CustomEvent('osmotron:sw-update-ready'));
    });
}
