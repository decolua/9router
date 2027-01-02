import { lazy, Suspense } from 'react';
export default function dynamic(load,{loading:Loading}={}){
  const Component=lazy(async()=>{const value=await load();return {default:value.default??value};});
  return props=><Suspense fallback={Loading?<Loading/>:null}><Component {...props}/></Suspense>;
}
