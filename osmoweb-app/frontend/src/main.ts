import { createApp } from 'vue';
import '@/styles/obsidian.css';
import App from './App.vue';

// Lock Obsidian Instrument Panel dark theme tokens
document.documentElement.classList.add('dark');
document.documentElement.setAttribute('data-theme', 'dark');

const autoRefresh = true; // Auto-refresh when a new service worker activates

const app = createApp(App);
app.mount('#app');

if (autoRefresh && 'serviceWorker' in navigator) {
    let refreshing = false;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (refreshing) return;
        refreshing = true;
        window.location.reload();
    });
}
