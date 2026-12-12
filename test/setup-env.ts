// A developer or container may run Pi with a relocated agent dir
// (PI_CODING_AGENT_DIR, ADR-0029). Tests that need a relocation set it
// themselves; every other test starts from Pi's default.
delete process.env.PI_CODING_AGENT_DIR;
