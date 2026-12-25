import { createRequire } from 'node:module'

const require = createRequire(new URL('../native/package.json', import.meta.url))
const { parse, tokenizer } = require('acorn')
const options = { ecmaVersion: 'latest' }
const groups = [
  ['<','<=','>','>=','===','!=='], ['==','!=','===','!==','<','>'],
  ['+','-','*','/','%','**'], ['&&','||'], ['+=','-=','*=','/='],
  ['++','--'], ['&','|','^'], ['<<','>>','>>>'],
]
const methods = [['min','max'],['floor','ceil','round','trunc'],['push','unshift'],
  ['shift','pop'],['some','every'],['slice','substring','substr'],['indexOf','lastIndexOf']]
const opposite = new Map([['<','<='],['>','>='],['+','-'],['*','/'],['===','!=='],['==','!=']]
  .flatMap(([a,b])=>[[a,b],[b,a]]))

export function canonical(source) {
  try {
    return JSON.stringify([...tokenizer(source,options)].map(t=>[t.type.label,t.value ?? null]))
  } catch { return null }
}

export function mutations(source) {
  let tree
  try { tree=parse(source,options) } catch { return [] }
  const candidates=new Map()
  const text=n=>source.slice(n.start,n.end)
  function edit(kind,start,end,value,priority) {
    const code=source.slice(0,start)+value+source.slice(end)
    if(code===source || code.length>9000) return
    if((candidates.get(code)?.priority ?? Infinity)>priority)
      candidates.set(code,{kind,code,priority})
  }
  const replace=(n,s,p,kind)=>edit(kind,n.start,n.end,s,p)
  function walk(n,parent) {
    if(!n || typeof n.type!=='string') return
    if(n.operator && n.left && n.right) {
      const gap=source.slice(n.left.end,n.right.start)
      const i=n.left.end+gap.indexOf(n.operator)
      if(i>=n.left.end) for(const group of groups) if(group.includes(n.operator))
        for(const op of group) edit('operator',i,i+n.operator.length,op,op===opposite.get(n.operator)?0:3)
      if(n.operator==='-') replace(n,'Math.abs('+text(n)+')',1,'absolute')
      if(n.type==='BinaryExpression') {
        replace(n,text(n.right)+' '+n.operator+' '+text(n.left),4,'swap')
        for(const side of [n.left,n.right]) replace(n,text(side),5,'remove operand')
      }
    }
    if(n.type==='UpdateExpression'){
      const i=n.prefix?n.start:n.end-2
      edit('update',i,i+2,n.operator==='++'?'--':'++',1)
    }
    if(n.type==='Literal' && typeof n.value==='boolean') replace(n,String(!n.value),0,'boolean')
    if(n.type==='Literal' && typeof n.value==='number') {
      for(const x of [n.value-1,n.value+1,0,1,2,-1]) replace(n,String(x),Math.abs(x-n.value)===1?1:4,'literal')
    }
    if(n.type==='UnaryExpression' && ['!','-','+'].includes(n.operator)) replace(n,text(n.argument),0,'unary')
    if(n.type==='IfStatement'||n.type==='ConditionalExpression') replace(n.test,'!('+text(n.test)+')',2,'negate')
    if(n.type==='ConditionalExpression') replace(n,text(n.test)+' ? '+text(n.alternate)+' : '+text(n.consequent),3,'branches')
    if(n.type==='MemberExpression') {
      if(n.computed) for(const op of ['+','-']) replace(n.property,'('+text(n.property)+')'+op+'1',2,'index')
      else for(const names of methods) if(names.includes(n.property.name))
        for(const name of names) replace(n.property,name,1,'method')
    }
    if(n.type==='CallExpression'){
      const args=n.arguments.map(text)
      for(let i=1;i<args.length;i++){
        const swapped=args.slice()
        swapped[i-1]=args[i]
        swapped[i]=args[i-1]
        edit('arguments',n.arguments[0].start,n.arguments.at(-1).end,swapped.join(', '),2)
      }
      if(args.length===1) replace(n,args[0],3,'unwrap')
    }
    if(n.type==='ReturnStatement' && n.argument) {
      for(const op of ['!','-','Math.abs']) replace(n.argument,op+'('+text(n.argument)+')',3,'return')
    }
    if(n.type==='BlockStatement') for(const a of n.body) {
      if(a.type==='ExpressionStatement') replace(a,'',4,'delete')
      for(const b of n.body) if(a!==b && a.type===b.type) replace(a,text(b),5,'statement')
    }
    if(n.type==='Identifier' && parent?.type==='BinaryExpression' && parent.left.type===parent.right.type)
      replace(n,text(n===parent.left?parent.right:parent.left),5,'operand')
    for(const child of Object.values(n)) {
      if(Array.isArray(child)) for(const item of child) walk(item,n)
      else if(child?.type) walk(child,n)
    }
  }
  walk(tree)
  const seen=new Set([canonical(source)])
  return [...candidates.values()].sort((a,b)=>a.priority-b.priority).filter(({code})=>{
    try { parse(code,options) } catch { return false }
    const key=canonical(code)
    if(!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}
