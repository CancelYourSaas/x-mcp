'use strict';

// Local state that xgorithm does not have: project briefs and which job belongs to which project.
const fs = require('fs');
const path = require('path');

// Briefs come from each project's own README; nothing here claims users, revenue or a launch.
const SEED = [
  {
    name: 'leadreplies',
    brief: 'Reddit lead generation: scrapes Reddit posts by keyword, scores leads with AI, and drafts outreach replies. Has a dashboard for managing businesses and keywords.',
    url: '', waitlistUrl: '', launchStatus: 'pre-launch',
  },
  {
    name: 'PassiveRanker',
    brief: 'AI-powered SEO automation: discover keywords, generate long-form articles, schedule publishing, and push to WordPress and other integrations.',
    url: '', waitlistUrl: '', launchStatus: 'pre-launch',
  },
  {
    name: 'x-mcp',
    brief: 'Open-source power-user layer for the xgorithm X growth tool: an MCP server and a local web page to find top posts and reply opportunities, generate and schedule posts, and review a calendar. Nothing publishes without explicit confirmation.',
    url: '', waitlistUrl: '', launchStatus: 'pre-launch',
  },
];

function createStore(dir) {
  const file = path.join(dir, 'store.json');
  let data;
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${file} is not valid JSON (${err.message}); fix or delete it`);
    }
    data.projects ||= [];
    data.jobProjects ||= {};
    data.replies ||= [];
    data.followerLog ||= [];
  } else {
    data = { projects: SEED.map((p) => ({ ...p })), jobProjects: {}, replies: [], followerLog: [] };
  }
  const save = () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  };
  if (!fs.existsSync(file)) save();

  const find = (name) => data.projects.find((p) => p.name.toLowerCase() === String(name || '').trim().toLowerCase());

  return {
    projects: () => data.projects.map((p) => ({ ...p })),
    getProject: (name) => { const p = find(name); return p ? { ...p } : null; },
    upsertProject(input) {
      const name = String(input?.name || '').trim();
      if (!name) throw new Error('project name is required');
      let p = find(name);
      if (!p) {
        p = { name, brief: '', url: '', waitlistUrl: '', launchStatus: 'pre-launch' };
        data.projects.push(p);
      }
      for (const k of ['brief', 'url', 'waitlistUrl', 'launchStatus']) {
        if (input[k] !== undefined) p[k] = String(input[k]);
      }
      save();
      return { ...p };
    },
    tagJob(jobId, project) {
      data.jobProjects[jobId] = project;
      save();
    },
    projectOf: (jobId) => data.jobProjects[jobId] || null,
    // Ledger of every reply we sent: { tweetId, tweetUrl, text, jobId, at }. Checked before each reply.
    // ponytail: JSON file, fine for thousands of replies; move to SQLite if it grows past that
    addReply(r) {
      data.replies.push(r);
      save();
    },
    replies: () => data.replies.map((r) => ({ ...r })),
    // Follower readings { at, handle, followers, following }, oldest first. ponytail: JSON file, one row per reading.
    addFollowers(r) { data.followerLog.push(r); data.followerLog = data.followerLog.slice(-2000); save(); },
    followerLog: () => data.followerLog.map((r) => ({ ...r })),
    jobIdsFor: (project) => Object.entries(data.jobProjects).filter(([, p]) => p === project).map(([id]) => id),
  };
}

module.exports = { createStore, SEED };
