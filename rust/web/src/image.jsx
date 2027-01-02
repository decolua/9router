export default function Image({fill,priority,unoptimized,quality,loader,style,...props}){
  return <img {...props} loading={priority?'eager':props.loading} style={fill?{position:'absolute',inset:0,width:'100%',height:'100%',...style}:style}/>;
}
