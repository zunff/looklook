import '@/styles/globals.css';
import { createRoot } from 'react-dom/client';
import { WatchApp } from '@/pages/watch/watch-app';

const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root 挂载点');
createRoot(root).render(<WatchApp />);
