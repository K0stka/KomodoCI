import { repoToken, validRepo } from './events.js';

const repo = process.argv[2];
if (!process.env.ACTIONS_SECRET || !repo || !validRepo.test(repo)) {
  console.error('Set ACTIONS_SECRET and pass an owner/repository argument.');
  process.exitCode = 1;
} else {
  console.log(repoToken(process.env.ACTIONS_SECRET, repo));
}
