export const CHECKPOINT_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/;
export const CHECKPOINT_PROJECT = /^[a-f0-9]{24}$/;
export const CHECKPOINT_STAGES = ['milestone', 'handoff', 'approval_pause', 'completion'];
export const CHECKPOINT_BYTE_LIMIT = 4096;
export const CHECKPOINT_TEXT_FIELDS = ['title', 'verified_work', 'delta', 'blockers', 'do_not_repeat', 'next_step'];
