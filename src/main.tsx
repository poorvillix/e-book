import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

// Remap deprecated 'unload' listeners (registered by epub.js when opening a book)
// to 'pagehide' to prevent browser Permissions-Policy console violations.
if (typeof window !== 'undefined' && typeof EventTarget !== 'undefined') {
  const origAdd = EventTarget.prototype.addEventListener;
  const origRemove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    return origAdd.call(this, type === 'unload' ? 'pagehide' : type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    return origRemove.call(this, type === 'unload' ? 'pagehide' : type, listener, options);
  };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
