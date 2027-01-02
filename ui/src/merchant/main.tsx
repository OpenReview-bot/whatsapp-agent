import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MerchantApp } from './MerchantApp';

const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><MerchantApp /></StrictMode>);
