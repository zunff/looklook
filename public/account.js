const $ = id => document.getElementById(id);
let user = null, rooms = [], busy = false;
const selected = new Set();
async function api(path, body) {
 const response = await fetch('/api/account/' + path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', ...(body === undefined ? {} : {headers:{'content-type':'application/json'},body:JSON.stringify(body)}) });
 const result = await response.json(); if (!response.ok) throw new Error(result.error || '请求失败'); return result;
}
function status(message) { $('account-status').textContent = message; }
async function run(action) { if (busy) return; busy = true; try { status('处理中…'); await action(); status(''); } catch(error) { status(error.message || '网络错误'); } finally { busy = false; } }
function filtered() { const q = $('search').value.trim().toLowerCase(); return rooms.filter(r => r.id.includes(q) || r.name.toLowerCase().includes(q)); }
function render() {
 $('auth-card').classList.toggle('hidden', !!user); $('user-card').classList.toggle('hidden', !user); $('managed-card').classList.toggle('hidden', !user);
 if (!user) return;
 $('who').textContent = `${user.username} · ${user.role === 'admin' ? '管理员' : '普通用户'}`;
 $('rooms-title').textContent = user.role === 'admin' ? '全部房间' : '我的房间';
 const list=$('managed-rooms');list.replaceChildren();
 for(const room of filtered()) {
  const row=document.createElement('article');row.className='managed-room';
  const check=document.createElement('input');check.type='checkbox';check.checked=selected.has(room.id);check.setAttribute('aria-label','选择 '+room.name);check.addEventListener('change',()=>{check.checked?selected.add(room.id):selected.delete(room.id)});
  const details=document.createElement('div');details.className='room-details';const title=document.createElement('strong');title.textContent=room.name;const hint=document.createElement('small');hint.textContent=`${room.id} · 房主：${room.owner || '尚未绑定账号'} · ${room.hostOnline?'房主在线':'房主离线'} · ${room.viewerCount} 位观众`;details.append(title,hint);
  const open=document.createElement('button');open.className='btn';open.textContent='进入房主端';open.addEventListener('click',()=>run(async()=>{const result=await api(`rooms/${encodeURIComponent(room.id)}/host`,{});sessionStorage.setItem('looklook.accountRoom',JSON.stringify(result));localStorage.setItem('looklook.host',JSON.stringify(result));location.href='/host'}));
  const remove=document.createElement('button');remove.className='btn delete-room';remove.textContent='删除';remove.addEventListener('click',()=>run(async()=>{const answer=prompt(`删除「${room.name}」不可撤销，将断开房主和 ${room.viewerCount} 位观众。\n请输入房间码 ${room.id} 确认：`);if(answer!==room.id)return;await api(`rooms/${encodeURIComponent(room.id)}/delete`,{confirm:answer});selected.delete(room.id);await loadRooms()}));row.append(check,details,open,remove);list.append(row);
 }
 if(!list.children.length)list.textContent='没有匹配的房间。';
}
async function loadRooms(){rooms=(await api('rooms')).rooms;render()}
async function refresh(){user=(await api('me')).user;render();if(user)await loadRooms()}
$('account-form').addEventListener('submit',e=>{e.preventDefault();run(async()=>{await api('login',{username:$('username').value,password:$('password').value});$('password').value='';await refresh()})});
$('register').addEventListener('click',()=>{if(!$('account-form').reportValidity())return;run(async()=>{await api('register',{username:$('username').value,password:$('password').value});$('password').value='';await refresh()})});
$('logout').addEventListener('click',()=>run(async()=>{await api('logout',{});sessionStorage.removeItem('looklook.accountRoom');user=null;rooms=[];selected.clear();render()}));
$('claim').addEventListener('click',()=>run(async()=>{let room;try{room=JSON.parse(localStorage.getItem('looklook.host') || 'null')}catch{}if(!room?.roomId||!room.hostKey)throw new Error('本浏览器没有旧的房主凭证，请在原浏览器登录后认领');if(!confirm(`将 ${room.roomId} 绑定到账号 ${user.username}？`))return;await api(`rooms/${encodeURIComponent(room.roomId)}/claim`,{hostKey:room.hostKey});await loadRooms()}));
$('refresh').addEventListener('click',()=>run(loadRooms));$('search').addEventListener('input',render);
$('select-all').addEventListener('click',()=>{for(const room of filtered())selected.add(room.id);render()});
$('delete-selected').addEventListener('click',()=>run(async()=>{const ids=[...selected];if(!ids.length)throw new Error('请先选择房间');const online=rooms.filter(r=>selected.has(r.id)&&(r.hostOnline||r.viewerCount)).length;if(prompt(`永久删除 ${ids.length} 个房间，其中 ${online} 个正在使用。此操作会断开所有连接！\n请输入 DELETE 确认：`)!=='DELETE')return;for(const id of ids){await api(`rooms/${encodeURIComponent(id)}/delete`,{confirm:id});selected.delete(id)}await loadRooms()}));
run(refresh);
