import '@/styles/globals.css';
import { createRoot } from 'react-dom/client';
import { HostApp } from '@/pages/host/host-app';

const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root 挂载点');
createRoot(root).render(<HostApp />);
