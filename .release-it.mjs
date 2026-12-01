import createPreset from 'conventional-changelog-conventionalcommits';

const hiddenTypes = ['refactor', 'chore', 'docs', 'test', 'ci', 'style', 'perf'];

const preset = {
  name: 'conventionalcommits',
  types: [
    { type: 'feat', section: 'Features' },
    { type: 'fix', section: 'Bug Fixes' },
    // conventional-changelog-conventionalcommits >= 10 dropped `hidden: true` for `effect: 'hidden'`.
    ...hiddenTypes.map((type) => ({ type, effect: 'hidden' })),
  ],
};

const presetWhatBump = createPreset(preset).whatBump;

/**
 * Hidden types no longer bump the version on their own since the preset v10: a branch holding
 * only chore/ci/docs… commits would end with "No new version to release". An approved release
 * must always produce a version, so fall back to a patch (the pre-v10 behaviour).
 */
const whatBump = (commits) =>
  presetWhatBump(commits) ?? { level: 2, reason: 'No feat/fix/breaking commit: patch release' };

export default {
  git: {
    commitMessage: 'chore(release): ${version}',
    tag: false,
    push: false,
    requireUpstream: false,
  },
  github: {
    tokenRef: 'GH_TOKEN',
  },
  npm: {
    publish: false,
  },
  plugins: {
    '@release-it/conventional-changelog': {
      header: 'Changelog',
      writerOpts: {
        groupBy: 'scope',
      },
      preset,
      whatBump,
      infile: 'CHANGELOG.md',
    },
    '@release-it/bumper': {
      out: './libs/dynamic-api/src/version.json',
    },
  },
};
