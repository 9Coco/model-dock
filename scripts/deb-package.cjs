// SPDX-License-Identifier: GPL-3.0-or-later
const { execFileSync } = require('node:child_process');
const { join, resolve } = require('node:path');

// Leave Electron's own desktop integration scripts intact. No privileged
// helpers, maintainer scripts or system services are added by ModelDock.
module.exports = ({ projectDir }) => ({
  artifactBuildCompleted({ target, file }) {
    if (target?.name === 'deb') {
      execFileSync('python3', [join(projectDir, 'scripts/verify-linux-deb.py'), resolve(file)], { stdio: 'inherit' });
    }
  },
});
