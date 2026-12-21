import type { BusinessAddition, Integration } from "../businessGrowth";
import type { LogicAction, LogicAtlas, LogicLayer, LogicWire } from "../projectLogic";
import type { SourceRef } from "../model";
import { pathFor } from "../projectLogic";

export function integrationLabel(link:Integration){
  if(link.direction==="shared")return "共用实现";
  if(link.direction==="invoked")return "原流程调用";
  return link.optional?"可选调用":"复用";
}

// This is a view projection. Neither source snapshots nor the model's report
// are mutated. Append after the original nodes so every old child path holds.
export function withAddition(atlas:LogicAtlas,addition?:BusinessAddition):LogicAtlas{
  const base=atlas.layers.project;
  if(!addition||!atlas.business||!base)return atlas;
  const {id,title,summary,steps,links,entry}=addition;
  const position=base.nodes.length;
  const wires:LogicWire[]=[];
  for(const target of new Set(links.map(link=>link.root))){
    const idx=base.nodes.findIndex(n=>n.id===target);
    if(idx<0)continue;
    const all=links.filter(l=>l.root===target);
    for(const direction of ["invoked","uses"] as const){
      const inbound=direction==="invoked";
      const group=all.filter(link=>(link.direction==="invoked")===inbound);
      if(!group.length)continue;
      const direct=group.filter(l=>l.direction!=="shared");
      const integration=direct.length?direction:"shared";
      const optional=direct.length>0&&direct.every(l=>l.optional);
      const label=integration==="shared"?"共用":optional&&direct.some(l=>l.step!=null&&steps[l.step]?.title.includes("回放"))?"回放":optional?"可选":inbound?"接入":"复用";
      const when=group.map(l=>integrationLabel(l)+" · "+l.callee+" · "+l.title).join("\n");
      wires.push({from:inbound?idx:position,to:inbound?position:idx,kind:integration==="shared"?"shared":"call",
        label,when,integration,evidence:group.flatMap(l=>[l.site,l.target])});
    }
  }
  const module=addition.module;
  if(!wires.length&&!module)return atlas;
  const common={role:"",input:"",output:""};
  const branch:LogicAction={...common,id,title,rule:addition.reading?.what??summary,evidence:[entry],addition:module?.localOnly?"local":"module",
    projectRole:addition.independent?"entry":"responsibility"};
  const project:LogicLayer={...base,nodes:[...base.nodes,branch],edges:[...base.edges,...wires]};
  const nodes=steps.map((s,i):LogicAction=>({...common,id:id+"/"+(module?s.refs[0].file:i),title:s.title,rule:s.detail,
    part:module?"file":undefined,projectRole:module?(module.entries.some(r=>r.file===s.refs[0].file)?"entry":"responsibility"):undefined,
    evidence:s.refs,terminal:true,addition:s.optional?"optional":"step"}));
  const edges:LogicWire[]=[];
  function connect(from:number,to:number,label:string,optional=false){
    edges.push({from,to,kind:"condition",label,when:nodes[to].rule,
      integration:optional?"optional":undefined,evidence:[nodes[from].evidence[0],nodes[to].evidence[0]]});
  }
  if(module){
    const groups=new Map<string,typeof module.calls>();
    for(const call of module.calls){
      const key=call.from+"/"+call.to;
      const group=groups.get(key)??[];
      group.push(call);groups.set(key,group);
    }
    for(const group of groups.values()){
      const {from,to,name}=group[0];
      const instances=group.filter(c=>c.construct).length;
      const label=group.length===1?name:instances===group.length?instances+" 处实例化":
        instances?group.length+" 处引用":group.length+" 处调用";
      edges.push({from,to,kind:"call",label,
        when:group.map(e=>nodes[from].title+" L"+e.site.line+" → "+nodes[to].title+" · "+e.name+" L"+e.target.line).join("\n"),
        evidence:group.flatMap(e=>[e.site,e.target])});
    }
  }else for(let i=1;i<nodes.length;i++){
    const optional=steps[i].optional;
    connect(i-1,i,optional?"启用":"下一步",optional);
    if(optional&&i+1<nodes.length)connect(i-1,i+1,"跳过",true);
  }
  const path=pathFor("project",position);
  return {...atlas,layers:{...atlas.layers,project,[path]:{nodes,edges,title,business:true}},
    routes:[...atlas.routes??[],{id,path,title,category:"core"}]};
}

export function moduleAtlas(modules:BusinessAddition[],revision:number):LogicAtlas{
  const files=modules.reduce((sum,m)=>sum+(m.module?.files.length??0),0);
  const base:LogicAtlas={origin:"local",business:true,project:true,revision,files,total:files,
    layers:{project:{business:true,title:"本地模块关系",nodes:[],edges:[]}}};
  const view=modules.reduce(withAddition,base);
  const positions=new Map(modules.flatMap((m,i)=>m.module!.files.map(r=>[r.file,i] as const)));
  for(const [from,m] of modules.entries()){
    const grouped=new Map<number,SourceRef[]>();
    for(const {site,target} of m.module?.external??[]){
      const to=positions.get(target.file);
      if(to===undefined||from===to)continue;
      const refs=grouped.get(to)??[];
      refs.push(site,target);grouped.set(to,refs);
    }
    for(const [to,evidence] of grouped)view.layers.project.edges.push({from,to,kind:"call",label:evidence.length/2+" 处调用",
      when:m.title+" 调用了「"+modules[to].title+"」中的实现。仅表示静态调用关系。",evidence});
  }
  return view;
}
