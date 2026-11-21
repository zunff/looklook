import '@/styles/globals.css';
import { createRoot } from 'react-dom/client';
import { AccountApp } from '@/pages/account/account-app';

const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root 挂载点');
createRoot(root).render(<AccountApp />);
