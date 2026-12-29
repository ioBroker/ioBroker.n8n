import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** How many lines of npm are shown if the installation fails */
const MAX_ERROR_LINES = 10;
/** The installing instance touches the lock file in this interval */
const LOCK_REFRESH_MS = 10_000;
/** A lock file that was not touched for this time belongs to an instance that does not run anymore */
const LOCK_STALE_MS = 60_000;
/** How often a waiting instance checks the lock file */
const LOCK_POLL_MS = 1_000;

export interface InstallOptions {
    /** Directory of the n8n engine. It is created if it does not exist */
    dir: string;
    /** Version of n8n to install */
    version: string;
    /** Returns the command to start npm, only called if an installation is required */
    getNpmCommand: () => string;
    /** Logger of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Stops the installation */
    signal?: AbortSignal;
}

function readJson(file: string): any {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Version of the completely installed n8n, or null if n8n is missing or its installation was not finished.
 *
 * The directory `node_modules` alone proves nothing: it stays there if the installation was interrupted.
 * npm writes `node_modules/.package-lock.json` as the last step, after all packages and their install scripts.
 *
 * @param dir directory of the n8n engine
 */
export function getInstalledVersion(dir: string): string | null {
    const modules = join(dir, 'node_modules');
    const version = readJson(join(modules, '.package-lock.json'))?.packages?.['node_modules/n8n']?.version;
    if (
        !version ||
        // An interrupted update leaves the list of the old version and files of the new one
        readJson(join(modules, 'n8n', 'package.json'))?.version !== version ||
        !existsSync(join(modules, 'n8n', 'bin', 'n8n')) ||
        !existsSync(join(modules, 'n8n-editor-ui', 'dist', 'index.html'))
    ) {
        return null;
    }
    return version;
}

/**
 * All instances on a host share one directory of n8n, so only one of them may install at a time.
 *
 * @param options directory, logger and signal of the installation
 * @returns function to release the lock
 */
async function lockInstallation(options: InstallOptions): Promise<() => void> {
    const file = join(options.dir, 'install.lock');
    let reported = false;

    for (;;) {
        options.signal?.throwIfAborted();
        try {
            writeFileSync(file, process.pid.toString(), { flag: 'wx' });
            break;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw e;
            }
        }
        const modified = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
        if (modified !== undefined && Date.now() - modified > LOCK_STALE_MS) {
            rmSync(file, { force: true });
            continue;
        }
        if (!reported) {
            reported = true;
            options.log.info('Another instance is installing n8n. Waiting until it is finished');
        }
        await sleep(LOCK_POLL_MS, undefined, { signal: options.signal });
    }

    const refresh = setInterval(() => {
        try {
            utimesSync(file, new Date(), new Date());
        } catch {
            // the file is only a hint for other instances
        }
    }, LOCK_REFRESH_MS);

    return () => {
        clearInterval(refresh);
        rmSync(file, { force: true });
    };
}

/** Stop npm together with the shell and the install scripts it has started */
function killTree(pid: number): void {
    try {
        if (process.platform === 'win32') {
            execFileSync('taskkill', ['/pid', pid.toString(), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
            // npm runs in its own process group
            process.kill(-pid, 'SIGKILL');
        }
    } catch {
        // already finished
    }
}

/**
 * Run `npm install`
 *
 * @param npmCommand command to start npm, already quoted if required
 * @param dir directory with the package.json
 * @param onOutput called with every output of npm
 * @param signal stops npm
 * @returns null if npm was successful, or the reason of the error
 */
function runNpmInstall(
    npmCommand: string,
    dir: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
): Promise<string | null> {
    return new Promise(resolve => {
        const child = spawn(`${npmCommand} install --omit=dev`, {
            cwd: dir,
            shell: true,
            windowsHide: true,
            detached: process.platform !== 'win32',
        });
        const stop = (): void => {
            if (child.pid) {
                killTree(child.pid);
            }
        };
        signal?.addEventListener('abort', stop, { once: true });
        let errors = '';

        child.stdout.setEncoding('utf8').on('data', (data: string) => onOutput(data));
        child.stderr.setEncoding('utf8').on('data', (data: string) => {
            // The reason is at the end
            errors = (errors + data).slice(-20_000);
            onOutput(data);
        });

        child.on('error', error => resolve(error.message));
        // "close" and not "exit": only then the output is complete
        child.on('close', (code, killedBy) => {
            signal?.removeEventListener('abort', stop);
            if (code === 0) {
                resolve(null);
                return;
            }
            const lines = errors.split(/\r?\n/).filter(line => line.trim());
            const npmErrors = lines.filter(line => /^npm (error|ERR!)/.test(line));
            const shown = npmErrors.length ? npmErrors.slice(0, MAX_ERROR_LINES) : lines.slice(-MAX_ERROR_LINES);
            resolve([killedBy ? `npm was stopped by ${killedBy}` : `npm exit code ${code}`, ...shown].join('\n'));
        });
    });
}

/**
 * Install n8n if the required version is not completely installed yet.
 *
 * @param options directory, version, npm and logger
 * @returns version of n8n that can be started. It is an older one if the update failed
 * @throws {Error} if there is no n8n that can be started
 */
export async function installEngine(options: InstallOptions): Promise<string> {
    const { dir, version } = options;
    if (getInstalledVersion(dir) === version) {
        return version;
    }

    mkdirSync(dir, { recursive: true });
    const unlock = await lockInstallation(options);
    try {
        // Another instance may have installed it in the meantime
        return getInstalledVersion(dir) === version ? version : await install(options);
    } finally {
        unlock();
    }
}

async function install(options: InstallOptions): Promise<string> {
    const { dir, version, getNpmCommand, log, signal } = options;
    const packageFile = join(dir, 'package.json');

    if (readJson(packageFile)?.dependencies?.n8n !== version) {
        writeFileSync(
            packageFile,
            JSON.stringify(
                { name: 'n8n-engine', version: '0.0.8', private: true, dependencies: { n8n: version } },
                null,
                4,
            ),
        );
    }

    log.info('Executing n8n installation... Please wait it can take a while!');
    const npmCommand = getNpmCommand();
    log.debug(`executing: "${npmCommand} install --omit=dev" in "${dir}"`);
    const error = await runNpmInstall(npmCommand, dir, text => log.debug(`[n8n-install] ${text}`), signal);
    signal?.throwIfAborted();

    // The files decide and not the exit code: npm can report an error although everything is installed
    const installed = getInstalledVersion(dir);
    if (installed === version) {
        if (error) {
            log.warn(`n8n ${version} is installed, but npm reported an error: ${error}`);
        } else {
            log.info(`n8n ${version} is installed`);
        }
        return version;
    }

    const reason = error || 'npm reported no error, but files of n8n are missing';
    if (installed) {
        log.warn(`Cannot update n8n to ${version}, version ${installed} is started. ${reason}`);
        return installed;
    }
    throw new Error(reason);
}
