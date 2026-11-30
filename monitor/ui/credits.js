// Keep the decimal precision supplied by the account, including fractional credits.
function codexCreditLabel(quota,authenticated,stale){
  const credits=authenticated===true?quota?.credits:null;
  if(!credits)return '확인 불가';
  let label;
  if(credits.unlimited) label='무제한';
  else if(typeof credits.balance==='string'&&/^\d{1,32}(?:\.\d{1,32})?$/.test(credits.balance)){
    const [integer,fraction='']=credits.balance.split('.');
    const decimals=fraction.replace(/0+$/,'');
    label=integer.replace(/\B(?=(\d{3})+(?!\d))/g,',')+(decimals?'.'+decimals:'');
  }else label=credits.hasCredits?'잔액 미제공':'확인 불가';
  if(stale)return label+' · 마지막 확인값';
  return label+(quota.creditFallback?' · 크레딧 사용 가능':'');
}
if(typeof module==='object')module.exports={codexCreditLabel};
