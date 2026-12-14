import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

interface ActiveDialog {
  child: ChildProcess;
  cancel: () => void;
}

let activeDialog: ActiveDialog | null = null;

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

export function cancelActiveDialog(): boolean {
  if (!activeDialog) {
    return false;
  }
  const current = activeDialog;
  activeDialog = null;
  current.cancel();
  return true;
}

function runEncodedPowerShell(script: string): Promise<string> {
  // Ensure we never accumulate stuck background dialogs.
  cancelActiveDialog();

  return new Promise((resolve, reject) => {
    const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${script}`;
    const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        windowsHide: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let cancelled = false;
    let settled = false;

    const entry: ActiveDialog = {
      child,
      cancel: () => {
        cancelled = true;
        killProcessTree(child);
        if (!settled) {
          settled = true;
          resolve('');
        }
      },
    };
    activeDialog = entry;

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (activeDialog === entry) {
        activeDialog = null;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (activeDialog === entry) {
        activeDialog = null;
      }
      if (settled) return;
      settled = true;
      if (cancelled) {
        resolve('');
        return;
      }
      if (code !== 0 && stderr.trim().length > 0) {
        reject(new Error(stderr.trim()));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

const WINFORMS_PREAMBLE = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Zap2NativeWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
`;

export async function pickVideoFile(): Promise<string | null> {
  const script = `
${WINFORMS_PREAMBLE}
$script:selectedPath = ''
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1, 1)

$owner.Add_Shown({
  [Zap2NativeWindow]::ShowWindow($owner.Handle, 5) | Out-Null
  [Zap2NativeWindow]::SetForegroundWindow($owner.Handle) | Out-Null

  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title = 'Choisir une vidéo à découper'
  $dialog.Filter = 'Fichiers vidéo|*.mp4;*.mkv;*.mov;*.avi;*.webm;*.m4v;*.ts;*.flv;*.wmv|Tous les fichiers|*.*'
  $dialog.Multiselect = $false
  $dialog.RestoreDirectory = $true

  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $script:selectedPath = $dialog.FileName
  }
  $dialog.Dispose()
  $owner.Close()
})

[System.Windows.Forms.Application]::Run($owner)
$owner.Dispose()
if ($script:selectedPath -ne '') {
  Write-Output $script:selectedPath
}
`;

  const output = await runEncodedPowerShell(script);
  return output.length > 0 ? output : null;
}

export async function pickOutputFolder(
  initialDir?: string,
): Promise<string | null> {
  const safeInitial = initialDir
    ? escapePowerShellSingleQuoted(path.resolve(initialDir))
    : '';

  const initialBlock = safeInitial
    ? `if (Test-Path -LiteralPath '${safeInitial}') { $dialog.SelectedPath = '${safeInitial}' }`
    : '';

  const script = `
${WINFORMS_PREAMBLE}
$script:selectedPath = ''
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1, 1)

$owner.Add_Shown({
  [Zap2NativeWindow]::ShowWindow($owner.Handle, 5) | Out-Null
  [Zap2NativeWindow]::SetForegroundWindow($owner.Handle) | Out-Null

  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = 'Choisir le dossier de sortie des clips'
  $dialog.ShowNewFolderButton = $true
  ${initialBlock}

  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $script:selectedPath = $dialog.SelectedPath
  }
  $dialog.Dispose()
  $owner.Close()
})

[System.Windows.Forms.Application]::Run($owner)
$owner.Dispose()
if ($script:selectedPath -ne '') {
  Write-Output $script:selectedPath
}
`;

  const output = await runEncodedPowerShell(script);
  return output.length > 0 ? output : null;
}

export async function openFolderInExplorer(folderPath: string): Promise<void> {
  const resolved = path.resolve(folderPath);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Le dossier n'existe pas : ${resolved}`);
  }

  const child = spawn('explorer.exe', [resolved], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}
