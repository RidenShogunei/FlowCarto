import assert from "node:assert/strict";
import test from "node:test";
import {build} from "esbuild";

const result=await build({
  stdin:{contents:["businessChanges","businessAtlas","businessWatch","modelAnalysis","view/growthGraph","view/businessLayout"]
    .map(name=>'export * from "./src/'+name+'"').join("\n"),resolveDir:process.cwd()},
  bundle:true,platform:"node",format:"esm",write:false
});
const {BusinessBaseline,BusinessWatch,businessAtlas,withAddition,businessLayout,moduleAtlas,ModelAnalysis}=await import(
  "data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].contents).toString("base64"));

const product="orders.py",extra="evals/quality_benchmark.py";
const orders="def purchase():\n    return price()\ndef price():\n    return 5\ndef quote():\n    return price()\n";
const evaluation=[
  "def load_cases(): return []",
  "def compare(x): return x",
  "def replay(): return quote()",
  "def run():",
  "    cases = load_cases()",
  "    actual = price()",
  "    score = compare(actual)",
  "    result = replay() if replay_enabled else []",
  "    report.write(score)",
  "if __name__ == '__main__':",
  "    run()"
].join("\n");
const at=(file,line,revision=1,endLine=line)=>({file,line,endLine,revision});
function revision(id,enabled=true){
  const files={[product]:orders};
  const sym=(file,name,start,end)=>({name,kind:"function",source:at(file,start,id,end)});
  const structure={files:[{file:product,symbols:[sym(product,"purchase",1,2),sym(product,"price",3,4),sym(product,"quote",5,6)]}],
    links:[],entries:[{title:"orders",kind:"script",source:at(product,1,id)}]};
  function call(from,line,to,target,conditions){
    structure.links.push({kind:"call",label:"call",source:at(from,line,id),target:at(to,target,id),conditions});
  }
  call(product,2,product,3);
  if(enabled){
    files[extra]=evaluation;
    structure.files.push({file:extra,symbols:[sym(extra,"load_cases",1,1),sym(extra,"compare",2,2),
      sym(extra,"replay",3,3),sym(extra,"run",4,9)]});
    structure.entries.push({title:"run",kind:"script",source:at(extra,10,id,11)});
    call(extra,11,extra,4);call(extra,5,extra,1);call(extra,6,product,3);call(extra,7,extra,2);
    call(extra,8,extra,3,["replay_enabled"]);call(extra,3,product,5);
  }
  return {id,files,changes:[],indexes:{python:{revision:id,issues:[],structure},http:{revision:id,issues:[],
    structure:{files:[],links:[],entries:[]}}}};
}

const node=(id,title,role,line)=>({id,title,role,detail:title,inspect:[],evidence:[at(product,line)]});
const root={overview:{assignments:[]},layer:{nodes:[
  node("submit","下单","entry",1),node("price","计算金额","responsibility",3),node("reply","报价","outcome",5)
],links:[{from:"submit",to:"price",title:"金额",evidence:[at(product,2)]},
  {from:"price",to:"reply",title:"报价",evidence:[at(product,5)]}]}};
const report={scope:{group:"product",include:[],exclude:[],extended:[]},business:{version:1,
  tasks:{overview:root,"overview/price":{layer:{nodes:[node("fee","计算价格","responsibility",4)],links:[]}}},gaps:{}}};
const base=revision(1,false);
const graph=()=>new BusinessBaseline(base,report);
const additions=r=>graph().compare(r).state.additions??[];

test("an independently launched evaluation adds a branch, keeps original paths, and has a conditional bypass",()=>{
  const {state,questions}=graph().compare(revision(2));
  assert.equal(questions.length,0);
  const [flow]=state.additions;
  assert(flow.independent&&flow.evaluation);
  assert.deepEqual(flow.links.map(l=>[l.rootTitle,l.optional]),[["计算金额",false],["报价",true]]);
  assert.equal(flow.steps.length,5);
  assert(flow.steps[3].optional);
  assert(flow.steps.flatMap(s=>s.refs).every(r=>r.revision===2));
  const atlas=businessAtlas(report,1,false),copy=JSON.stringify(atlas);
  const view=withAddition(atlas,flow);
  assert.equal(JSON.stringify(atlas),copy);
  assert.equal(view.layers["project/1"],atlas.layers["project/1"]);
  assert.equal(view.layers.project.nodes.length,4);
  assert(view.layers["project/3"].edges.some(e=>e.from===2&&e.to===4));
  assert(view.layers.project.edges.filter(e=>e.integration).every(e=>e.from===3));
  assert.equal(withAddition(atlas,undefined),atlas);
  for(const [width,height] of [[900,780],[1100,485]]){
    const layout=businessLayout(view.layers.project,width,height);
    assert.equal(layout.nodes.length,4);
    assert(layout.wires.every(w=>w.x>0&&w.y>0&&!w.path.includes("NaN")));
  }
});

test("a reference shared by two rules is not a direct call between those rules",()=>{
  const dual=structuredClone(report);
  dual.business.tasks.overview.layer.nodes[2].evidence.push(at(product,3));
  const [flow]=new BusinessBaseline(base,dual).compare(revision(2)).state.additions;
  const shared=flow.links.filter(l=>l.callee==="price");
  assert.equal(shared.length,2);assert(shared.every(l=>l.direction==="shared"));
  const projection=withAddition(businessAtlas(dual,1,false),flow);
  assert(projection.layers.project.edges.some(e=>e.integration==="shared"&&e.kind==="shared"));
});

test("imports, unreachable helpers, incomplete indexes and explicitly excluded scripts do not create integrations",()=>{
  for(const mode of ["import","unresolved","orphan","broken","unavailable"]){
    const r=revision(2),index=r.indexes.python;
    if(mode==="orphan")index.structure.links=index.structure.links.filter(e=>e.source.line!==11);
    if(mode==="broken")index.issues.push({file:extra,line:1,message:"syntax"});
    if(mode==="unavailable")r.inventory={unavailable:[extra]};
    for(const edge of index.structure.links.filter(e=>e.source.file===extra&&e.target.file===product)){
      if(mode==="import")edge.kind="import";
      if(mode==="unresolved")edge.unresolved=true;
    }
    assert.deepEqual(additions(r),[],mode);
  }
  const scoped={...report,scope:{...report.scope,exclude:[extra]}};
  assert.deepEqual(new BusinessBaseline(base,scoped).compare(revision(2)).state.additions,[]);
});

test("the old graph survives manual rounds, re-indexing and undo without a model call",()=>{
  const watch=new BusinessWatch(()=>{throw Error("unexpected model request")},5);
  const scope=graph().selection;
  watch.adopt(base,report);
  const current=revision(2);
  watch.sync(current,scope);
  const id=watch.state.additions[0].id;
  watch.startRound(current);watch.sync(current,scope);
  assert.equal(watch.state.round.items.length,0);
  assert.equal(watch.state.additions[0].id,id);
  const edit=revision(3),indexes=edit.indexes;
  edit.indexes=undefined;
  watch.sync(edit,scope);
  assert(watch.state.additions[0].pending);
  edit.indexes=indexes;
  indexes.python.structure.links=indexes.python.structure.links.filter(e=>e.source.file!==extra||e.source.line!==8);
  watch.sync(edit,scope);
  const [flow]=watch.state.additions;
  assert(!flow.pending);assert.equal(flow.id,id);
  assert(!flow.links.some(l=>l.callee==="quote"));
  assert.equal(flow.steps.length,4);
  watch.sync(revision(4,false),scope);
  assert.equal(watch.state.additions.length,0);
  assert.equal(watch.state.round.files,1);
  assert.equal(watch.report,report);
  watch.cancel();
});

test("a newly called product helper is downstream of its original caller, not an extra independent entry",()=>{
  const r=revision(2,false),helper="discount.py",index=r.indexes.python.structure;
  r.files[helper]="def discount(): return 1\n";
  r.files[product]=orders.replace("return price()","return discount()");
  index.files.push({file:helper,symbols:[{name:"discount",kind:"function",source:at(helper,1,2)}]});
  index.links=[{kind:"call",label:"call",source:at(product,2,2),target:at(helper,1,2)}];
  const [flow]=additions(r);
  assert(!flow.evaluation&&!flow.independent);
  assert.equal(flow.links[0].direction,"invoked");
  const view=withAddition(businessAtlas(report,1,false),flow);
  assert(view.layers.project.edges.some(e=>e.from===0&&e.to===3&&e.integration==="invoked"));
});

function billing(){
  const r=revision(2,false),index=r.indexes.python.structure;
  const files=["__main__","preview","prepare","rules/limit","rules/records"].map(f=>"billing/"+f+".py");
  r.files["billing/__init__.py"]='"Billing tools"';
  index.files.push({file:"billing/__init__.py",symbols:[]});
  const body=["return prepare()","return prepare()","limit()\n    return limit()","return records()","return 5"];
  const call=(a,line,b)=>index.links.push({kind:"call",label:"call",source:at(files[a],line,2),target:at(files[b],1,2)});
  files.forEach((file,i)=>{
    const name=i<2?"main":file.split("/").at(-1).slice(0,-3);
    r.files[file]="def "+name+"():\n    "+body[i]+"\n";
    index.files.push({file,symbols:[{name,kind:"function",source:at(file,1,2,i===2?3:2)}]});
    if(i>=2)return;
    r.files[file]+="if __name__ == '__main__':\n    main()\n";
    index.entries.push({title:"run",kind:"script",source:at(file,3,2,4)});
    call(i,4,i);
  });
  call(0,2,2);call(1,2,2);call(2,2,3);call(2,3,3);call(3,2,4);
  return r;
}

test("two independent entries form one module with no fabricated business or sequential edges",()=>{
  const watch=new BusinessWatch(()=>{throw Error("unexpected request")},5);
  const r=billing(),scope=graph().selection;
  watch.adopt(base,report);watch.sync(r,scope);
  const [flow]=watch.state.additions;
  assert.equal(watch.state.additions.length,1);
  assert.equal(flow.module.files.length,6);
  assert.equal(flow.module.entries.length,2);
  assert.equal(flow.module.calls.length,5);
  assert.equal(flow.links.length,0);
  const view=withAddition(businessAtlas(report,1,false),flow);
  assert.equal(view.layers.project.nodes.length,4);
  assert.equal(view.layers.project.edges.length,2);
  const child=view.layers["project/3"];
  assert.equal(child.nodes.length,5);
  assert.deepEqual(child.edges.map(e=>[e.from,e.to,e.evidence.length]),[[0,2,2],[1,2,2],[2,3,4],[3,4,2]]);
  watch.startRound(r);watch.sync(r,scope);
  assert.equal(watch.state.additions[0].id,flow.id);
  watch.sync(revision(3,false),scope);
  assert.deepEqual(watch.state.additions,[]);
  watch.cancel();
});

test("bridges to existing business rules require reachability through the module",()=>{
  const r=billing(),index=r.indexes.python.structure,file="billing/rules/records.py";
  r.files[file]="def records():\n    return price()\ndef dormant():\n    return quote()";
  index.files.find(f=>f.file===file).symbols.push({name:"dormant",kind:"function",source:at(file,3,2,4)});
  for(const [line,target] of [[2,3],[4,5]])index.links.push({kind:"call",label:"call",
    source:at(file,line,2),target:at(product,target,2)});
  const [flow]=additions(r);
  assert.deepEqual(flow.links.map(l=>[l.rootTitle,l.direction,l.step]),[["计算金额","uses",4]]);
});

test("declared packages survive dynamic dispatch without inventing calls or leaking excluded sources",()=>{
  const r=billing();
  for(const e of r.indexes.python.structure.links)if(e.source.file!==e.target.file)e.unresolved=true;
  const [flow]=additions(r);
  assert.equal(flow.module.files.length,6);
  assert.deepEqual(flow.module.calls,[]);
  assert.deepEqual(withAddition(businessAtlas(report,1,false),flow).layers["project/3"].edges,[]);
  const scoped={...report,scope:{...report.scope,exclude:["billing/"]}};
  assert.deepEqual(new BusinessBaseline(base,scoped).compare(r).state.additions,[]);
});

test("the current live index works without a model or historical snapshots and never overlays history",()=>{
  const r=billing(),model=new ModelAnalysis(undefined,()=>{});
  model.latestChanged(r);
  const modules=model.view(r,true).localModules;
  assert.equal(modules.length,1);
  assert.equal(modules[0].module.localOnly,true);
  assert.equal(moduleAtlas(modules,r.id).layers["project/0"].edges.length,4);
  assert.equal(model.view(r,false).localModules,undefined);
  model.latestChanged(base);
  assert.deepEqual(model.view(base,true).localModules,[]);
  model.stop();
});
