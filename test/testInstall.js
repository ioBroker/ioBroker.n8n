// Unit tests for the installation of n8n. A small script plays the role of npm, no JS-Controller is required.
// The tests run against the build output, so call "npm run build" before.
const { expect } = require('chai');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { getInstalledVersion, installEngine } = require('../dist/lib/install');

const VERSION = '2.35.7';
const OLD_VERSION = '2.30.0';

describe('Installation of n8n', () => {
    let root;
    let dir;
    let logs;
    let npmCalls;

    /** Writes the files that npm leaves in node_modules. Without `complete` as if npm was interrupted */
    function writeModules(version, complete = true) {
        const modules = join(dir, 'node_modules');
        mkdirSync(join(modules, 'n8n', 'bin'), { recursive: true });
        mkdirSync(join(modules, 'n8n-editor-ui', 'dist'), { recursive: true });
        writeFileSync(join(modules, 'n8n', 'package.json'), JSON.stringify({ name: 'n8n', version }));
        writeFileSync(join(modules, 'n8n', 'bin', 'n8n'), '');
        writeFileSync(join(modules, 'n8n-editor-ui', 'dist', 'index.html'), '<title>');
        if (complete) {
            writeFileSync(
                join(modules, '.package-lock.json'),
                JSON.stringify({ packages: { 'node_modules/n8n': { version } } }),
            );
        }
    }

    /** @param script what npm does: `install(version)` installs n8n, `cwd` is the directory of the engine */
    function install(script = '', signal) {
        const file = join(root, 'npm.js');
        writeFileSync(
            file,
            `const { mkdirSync, writeFileSync } = require('node:fs');
            function install(version) {
                mkdirSync('node_modules/n8n/bin', { recursive: true });
                mkdirSync('node_modules/n8n-editor-ui/dist', { recursive: true });
                writeFileSync('node_modules/n8n/package.json', JSON.stringify({ version }));
                writeFileSync('node_modules/n8n/bin/n8n', '');
                writeFileSync('node_modules/n8n-editor-ui/dist/index.html', '');
                writeFileSync('node_modules/.package-lock.json', JSON.stringify({ packages: { 'node_modules/n8n': { version } } }));
            }
            ${script}`,
        );
        const log = level => text => logs.push(`${level}: ${text}`);
        return installEngine({
            dir,
            version: VERSION,
            getNpmCommand: () => {
                npmCalls++;
                return `"${process.execPath}" "${file}"`;
            },
            log: { debug: log('debug'), info: log('info'), warn: log('warn') },
            signal,
        });
    }

    async function getError(promise) {
        try {
            await promise;
        } catch (e) {
            return e.message;
        }
        throw new Error('The installation must fail');
    }

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'n8n install '));
        dir = join(root, 'n8n-engine');
        logs = [];
        npmCalls = 0;
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('installs n8n in a new directory', async () => {
        expect(await install(`install('${VERSION}')`)).to.equal(VERSION);
        expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies.n8n).to.equal(VERSION);
        expect(logs).to.include(`info: n8n ${VERSION} is installed`);
    });

    it('does not start npm if the version is installed', async () => {
        await install(`install('${VERSION}')`);
        expect(await install()).to.equal(VERSION);
        expect(npmCalls).to.equal(1);
    });

    it('reports the error of npm if exit code is 1 and does not say that n8n is installed', async () => {
        const error = await getError(
            install(
                `console.error('npm warn deprecated\\nnpm error code ENOSPC\\nnpm error no space left'); process.exitCode = 1;`,
            ),
        );
        expect(error).to.equal('npm exit code 1\nnpm error code ENOSPC\nnpm error no space left');
        expect(logs.join('\n')).not.to.contain('is installed');
    });

    it('reports the last lines if npm itself cannot be started', async () => {
        const error = await getError(install(`console.error('npm: not found'); process.exitCode = 127;`));
        expect(error).to.equal('npm exit code 127\nnpm: not found');
    });

    it('fails if npm reports no error but n8n is missing', async () => {
        expect(await getError(install())).to.contain('files of n8n are missing');
    });

    it('fails if npm was stopped', async () => {
        await getError(install(`process.kill(process.pid, 'SIGKILL');`));
    });

    it('tries again after a failed installation, even if node_modules exists', async () => {
        await getError(install(`mkdirSync('node_modules'); process.exitCode = 1;`));
        expect(existsSync(join(dir, 'node_modules'))).to.be.true;
        expect(await install(`install('${VERSION}')`)).to.equal(VERSION);
        expect(npmCalls).to.equal(2);
    });

    it('tries again after an interrupted installation', async () => {
        writeModules(VERSION, false);
        expect(getInstalledVersion(dir)).to.be.null;
        expect(await install(`install('${VERSION}')`)).to.equal(VERSION);
        expect(npmCalls).to.equal(1);
    });

    it('accepts exit code 1 with a warning if n8n is completely installed', async () => {
        expect(await install(`install('${VERSION}'); process.exitCode = 1;`)).to.equal(VERSION);
        expect(logs.some(line => line.startsWith('warn: ') && line.includes('npm exit code 1'))).to.be.true;
    });

    it('starts the old version if the update fails and tries again on the next start', async () => {
        writeModules(OLD_VERSION);
        expect(await install('process.exitCode = 1;')).to.equal(OLD_VERSION);
        expect(logs.some(line => line.startsWith(`warn: Cannot update n8n to ${VERSION}`))).to.be.true;
        expect(await install(`install('${VERSION}')`)).to.equal(VERSION);
        expect(npmCalls).to.equal(2);
    });

    it('does not start a mix of two versions after an interrupted update', async () => {
        writeModules(OLD_VERSION);
        writeModules(VERSION, false);
        expect(await getError(install('process.exitCode = 1;'))).to.contain('npm exit code 1');
    });

    it('starts npm only once if two instances install at the same time', async () => {
        const script = `setTimeout(() => install('${VERSION}'), 500);`;
        expect(await Promise.all([install(script), install(script)])).to.deep.equal([VERSION, VERSION]);
        expect(npmCalls).to.equal(1);
        expect(logs.some(line => line.startsWith('info: Another instance is installing'))).to.be.true;
        expect(existsSync(join(dir, 'install.lock'))).to.be.false;
    }).timeout(10000);

    it('ignores the lock of an instance that does not run anymore', async () => {
        mkdirSync(dir);
        const lock = join(dir, 'install.lock');
        writeFileSync(lock, '1');
        const old = new Date(Date.now() - 120000);
        utimesSync(lock, old, old);
        expect(await install(`install('${VERSION}')`)).to.equal(VERSION);
    });

    it('stops npm and all its processes if the adapter stops', async () => {
        const controller = new AbortController();
        const alive = join(root, 'alive');
        // npm starts an install script, that writes a file again and again
        const child = `setInterval(() => require('node:fs').writeFileSync(process.argv[1], Date.now().toString()), 50)`;
        const script = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}, ${JSON.stringify(alive)}]); setInterval(() => {}, 1000);`;
        const installation = getError(install(script, controller.signal));
        while (!existsSync(alive)) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        controller.abort();
        await installation;
        await new Promise(resolve => setTimeout(resolve, 300));
        const last = readFileSync(alive, 'utf8');
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(readFileSync(alive, 'utf8')).to.equal(last);
        expect(existsSync(join(dir, 'install.lock'))).to.be.false;
    }).timeout(10000);
});
