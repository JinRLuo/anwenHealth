// Produce real v1 ciphertext with the unmodified Node.js implementation.
const {repository} = require('../../../server/repository')
const {diskStorage} = require('../../../server/storage')
const [database, directory] = process.argv.slice(2)
const repo = repository({database,storage:diskStorage(directory),key:Buffer.alloc(32,0x11),namespace:'wx-test:disk'})
async function create() {
  const first = repo.session('legacy')
  const owner = first.account
  repo.session('friend','',repo.account(owner).inviteCode)
  repo.createOrder(owner,0)
  const visit = repo.mutate(owner,{revision:1,action:'saveVisit',input:{
    kind:'门诊',org:'示例医院',dept:'示例科',start:'2026-01-01'
  }}).result
  const file = await repo.stage(owner,Buffer.from('%PDF-test legacy'))
  repo.mutate(owner,{revision:2,action:'importFile',input:{
    ticket:file.ticket,name:'test.pdf',source:'微信聊天',visitId:visit.id
  }})
}
create().finally(()=>repo.close())
