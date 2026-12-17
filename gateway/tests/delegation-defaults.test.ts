import test from 'node:test';
import assert from 'node:assert/strict';
import {delegationDefaults} from '../src/config.js';

test('MCP runtime and workspace defaults use bounded values and preserve legacy fallbacks',()=>{
  for(const bad of ['','0','-1','0.5','121','NaN','2e1','  ']){
    assert.deepEqual(delegationDefaults({AGENT_MCP_DEFAULT_RUNTIME_MINUTES:bad,AGENT_MCP_DEFAULT_WORKSPACE_MODE:'unknown'}),{minutes:120,workspace:'auto'});
  }
  for(const mode of ['current','isolated','auto']){
    assert.deepEqual(delegationDefaults({AGENT_MCP_DEFAULT_RUNTIME_MINUTES:'60',AGENT_MCP_DEFAULT_WORKSPACE_MODE:mode}),{minutes:60,workspace:mode});
  }
});
