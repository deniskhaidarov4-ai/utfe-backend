// mirrors.js — v2.3.6: Network Settings (Overpass mirrors) modal extracted from app.js.

import { state } from './state.js';
import { fetchGlobalConfig, saveGlobalConfigToDb } from './firebase.js';
import { DEFAULT_MIRRORS } from './overpass.js';

// v2.3.11.5: must match the email in firestore rules' config/global clause
// (`emailOf() == "deniskhaidarov4@gmail.com"`), or the admin UI shows Save and
// then the write is denied by the rules.
const ADMIN_EMAIL = "deniskhaidarov4@gmail.com";

function renderMirrorList(containerId, mirrors, isLocal) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';
    
    mirrors.forEach((url, idx) => {
        const row = document.createElement('div');
        row.className = 'mirror-row';
        
        const dot = document.createElement('div');
        dot.className = 'status-dot';
        
        const input = document.createElement('input');
        input.value = url;
        input.readOnly = !isLocal && state.currentUserEmail !== ADMIN_EMAIL;
        
        row.appendChild(dot);
        row.appendChild(input);
        
        if (isLocal) {
            input.addEventListener('change', (e) => {
                const newVal = e.target.value.trim();
                if (newVal) mirrors[idx] = newVal;
                else mirrors.splice(idx, 1);
                saveLocalMirrors();
                renderMirrorList(containerId, mirrors, isLocal);
            });
            
            const delBtn = document.createElement('button');
            delBtn.innerText = '✖';
            delBtn.style.cssText = 'background: none; border: none; color: #dc3545; cursor: pointer; font-weight: bold; font-size: 14px; padding: 0 4px;';
            delBtn.onclick = () => {
                mirrors.splice(idx, 1);
                saveLocalMirrors();
                renderMirrorList(containerId, mirrors, isLocal);
            };
            row.appendChild(delBtn);
        }
        
        container.appendChild(row);
    });
}

function saveLocalMirrors() {
    localStorage.setItem('ufa_local_mirrors', JSON.stringify(state.localMirrors));
}

async function testMirrors(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const rows = container.querySelectorAll('.mirror-row');
    
    for (const row of rows) {
        const dot = row.querySelector('.status-dot');
        const input = row.querySelector('input');
        let url = input.value.trim();
        
        if (!url) continue;
        if (!url.startsWith('http')) url = 'https://' + url;
        
        dot.className = 'status-dot testing';
        
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);
            
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: 'data=' + encodeURIComponent('[out:json];node(1);out;'),
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            
            if (resp.ok) {
                dot.className = 'status-dot success';
            } else {
                dot.className = 'status-dot error';
            }
        } catch (e) {
            dot.className = 'status-dot error';
        }
    }
}

document.getElementById('openNetworkSettingsBtn')?.addEventListener('click', async () => {
    try {
        const stored = localStorage.getItem('ufa_local_mirrors');
        if (stored) state.localMirrors = JSON.parse(stored);
    } catch (e) {}

    try {
        await fetchGlobalConfig();
    } catch (e) {
        console.warn("Network Settings: could not refresh global mirrors — using cached values.", e);
    }

    if (state.globalMirrors.length === 0) {
        state.globalMirrors = [...DEFAULT_MIRRORS];
    }
    
    renderMirrorList('globalMirrorsList', state.globalMirrors, false);
    renderMirrorList('localMirrorsList', state.localMirrors, true);
    
    const saveGlobalBtn = document.getElementById('saveGlobalMirrorsBtn');
    if (saveGlobalBtn) {
        saveGlobalBtn.style.display = (state.currentUserEmail === ADMIN_EMAIL) ? 'inline-block' : 'none';
    }
    
    document.getElementById('networkSettingsModal').classList.add('show');
});

document.getElementById('closeNetworkSettingsBtn')?.addEventListener('click', () => {
    document.getElementById('networkSettingsModal').classList.remove('show');
});

document.getElementById('addMirrorBtn')?.addEventListener('click', () => {
    const input = document.getElementById('newMirrorInput');
    let url = input.value.trim();
    
    if (url) {
        if (!url.startsWith('http')) url = 'https://' + url;
        state.localMirrors.push(url);
        input.value = '';
        saveLocalMirrors();
        renderMirrorList('localMirrorsList', state.localMirrors, true);
    }
});

document.getElementById('newMirrorInput')?.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        document.getElementById('addMirrorBtn')?.click();
    }
});

document.getElementById('saveLocalMirrorsBtn')?.addEventListener('click', () => {
    saveLocalMirrors();
    alert("Local overrides saved to your device.");
});

document.getElementById('testGlobalMirrorsBtn')?.addEventListener('click', () => testMirrors('globalMirrorsList'));
document.getElementById('testLocalMirrorsBtn')?.addEventListener('click', () => testMirrors('localMirrorsList'));

document.getElementById('saveGlobalMirrorsBtn')?.addEventListener('click', async () => {
    if (state.currentUserEmail !== ADMIN_EMAIL) return alert("Only the administrator can save global mirrors.");
    
    const container = document.getElementById('globalMirrorsList');
    const inputs = container.querySelectorAll('input');
    const newMirrors = Array.from(inputs).map(i => i.value.trim()).filter(Boolean);
    
    if (await saveGlobalConfigToDb(newMirrors)) {
        state.globalMirrors = newMirrors;
        alert("Global mirrors updated successfully.");
    } else {
        alert("Failed to update global mirrors. Check your Firebase permissions.");
    }
});